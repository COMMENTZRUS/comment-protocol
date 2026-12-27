import { NextRequest, NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { getCronSecrets } from "@/lib/cron-auth";
import { getPrivyUserEthWallets, verifyPrivyUserOwnsSolanaWallet } from "@/lib/privy";
import { createHash, timingSafeEqual } from "node:crypto";
import {
  getDailyWindowForEpochDate,
  isValidEthAddress,
  isValidSolanaAddress,
  normalizeTopicKey,
} from "@/lib/prize-pools/config";
import { ensurePrizePool } from "@/lib/prize-pools/service";
import type { ExternalRankingEntry } from "@/lib/prize-pools/ranking";
import { resolveTopNewsBoardInfo } from "@/lib/protocol/category";
import { HUMANITY_TIER_PRIVY_AUTH } from "@/lib/protocol/reputation";

export const dynamic = "force-dynamic";

const MAX_BOARDS_PER_SYNC = 50;
const MAX_ENTRIES_PER_BOARD = 100;
const MAX_SAFE_SCORE = 1_000_000_000;
const MIN_L2_SYNC_SECRET_LENGTH = 24;

function sha256Digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function verifyL2SyncBearer(authorization: string | null): boolean {
  // Prefer dedicated L2 sync secrets (>= 24 chars); fall back to admin/cron secrets (>= 24 chars)
  // only when no valid dedicated secret is configured.
  const dedicatedSecrets = [
    process.env.L2_RANKING_SYNC_SECRET?.trim(),
    process.env.L2_SYNC_SECRET?.trim(),
  ].filter((s): s is string => Boolean(s && s.length >= MIN_L2_SYNC_SECRET_LENGTH));

  const acceptedSecrets =
    dedicatedSecrets.length > 0
      ? dedicatedSecrets
      : [process.env.PROTOCOL_ADMIN_SECRET?.trim(), ...getCronSecrets()].filter(
          (s): s is string => Boolean(s && s.length >= MIN_L2_SYNC_SECRET_LENGTH),
        );

  if (acceptedSecrets.length === 0 || !authorization) return false;
  const match = authorization.match(/^Bearer\s+(.+)$/i);
  const token = match?.[1]?.trim();
  if (!token) return false;

  const presented = sha256Digest(token);
  let matched = false;
  for (const secret of acceptedSecrets) {
    if (timingSafeEqual(presented, sha256Digest(secret))) {
      matched = true;
    }
  }
  return matched;
}

type SyncBoardPayload = {
  topicKey?: unknown;
  label?: unknown;
  entries?: unknown;
};

/**
 * POST /api/v1/pools/sync-rankings
 * Authenticated server-to-server bridge allowing L2 apps (e.g. TopNews) to push daily
 * board contributor rankings (headline posts + upvotes + comments) into Comment Protocol L1's
 * canonical `PoolExternalRanking` table.
 *
 * When Comment Protocol's daily `/api/cron/distribute-pools` runs, every funded L2 board pool
 * distributes 1%/day via the single canonical Solana `usdc-prize-splitter`, anchors an
 * Option 3 Daily Tally Receipt (IPFS + Solana Memo v2), and credits users' unified L1 wallets.
 */
export async function POST(req: NextRequest) {
  if (!verifyL2SyncBearer(req.headers.get("authorization"))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let body: {
    appId?: unknown;
    epochDate?: unknown;
    boards?: unknown;
  };
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }

  const appId =
    typeof body.appId === "string" ? body.appId.trim().toLowerCase() : "";
  const epochDate =
    typeof body.epochDate === "string" ? body.epochDate.trim() : "";

  if (!appId || !/^[a-z0-9_-]{2,32}$/.test(appId)) {
    return NextResponse.json({ error: "Invalid appId." }, { status: 400 });
  }
  if (!getDailyWindowForEpochDate(epochDate)) {
    return NextResponse.json(
      { error: "epochDate must be a valid YYYY-MM-DD date." },
      { status: 400 }
    );
  }
  if (!Array.isArray(body.boards) || body.boards.length === 0) {
    return NextResponse.json(
      { error: "boards must be a non-empty array." },
      { status: 400 }
    );
  }

  const boards = (body.boards as SyncBoardPayload[]).slice(0, MAX_BOARDS_PER_SYNC);

  // Pre-resolve / auto-upsert L1 User accounts for any ranked contributor with a Privy DID
  // so that even a brand-new L2 headline poster receives L1 prize pool earnings seamlessly.
  const privyCandidates = new Map<
    string,
    { username?: string; walletAddress?: string; ethWalletAddress?: string }
  >();
  for (const b of boards) {
    if (!Array.isArray(b.entries)) continue;
    for (const raw of b.entries.slice(0, MAX_ENTRIES_PER_BOARD)) {
      if (!raw || typeof raw !== "object") continue;
      const e = raw as Record<string, unknown>;
      const privyDid = typeof e.privyDid === "string" ? e.privyDid.trim() : "";
      if (!privyDid || !privyDid.startsWith("did:privy:")) continue;
      const username = typeof e.username === "string" ? e.username.trim() : undefined;
      const walletAddress =
        typeof e.walletAddress === "string" && isValidSolanaAddress(e.walletAddress.trim())
          ? e.walletAddress.trim()
          : undefined;
      const ethWalletAddress =
        typeof e.ethWalletAddress === "string" && isValidEthAddress(e.ethWalletAddress.trim())
          ? e.ethWalletAddress.trim().toLowerCase()
          : undefined;
      if (!privyCandidates.has(privyDid)) {
        privyCandidates.set(privyDid, { username, walletAddress, ethWalletAddress });
      }
    }
  }

  const userIdByPrivyDid = new Map<string, string>();
  if (privyCandidates.size > 0) {
    const existingUsers = await prisma.user.findMany({
      where: { privyDid: { in: Array.from(privyCandidates.keys()) } },
      select: { id: true, privyDid: true, username: true, walletAddress: true, ethWalletAddress: true },
    });
    const existingByPrivy = new Map(existingUsers.map((u) => [u.privyDid, u]));

    for (const [privyDid, meta] of privyCandidates.entries()) {
      const existing = existingByPrivy.get(privyDid);
      if (existing) {
        userIdByPrivyDid.set(privyDid, existing.id);
        // Best-effort hydrate missing username separately from verified wallets so a
        // P2002 username collision never discards verified wallet updates (L-V3-2).
        if (!existing.username && meta.username) {
          await prisma.user
            .update({ where: { id: existing.id }, data: { username: meta.username } })
            .catch(() => null);
        }
        if (
          !existing.walletAddress &&
          meta.walletAddress &&
          (await verifyPrivyUserOwnsSolanaWallet(privyDid, meta.walletAddress).catch(() => false))
        ) {
          await prisma.user
            .update({ where: { id: existing.id }, data: { walletAddress: meta.walletAddress } })
            .catch(() => null);
        }
        if (!existing.ethWalletAddress && meta.ethWalletAddress) {
          const ownedEth = await getPrivyUserEthWallets(privyDid).catch(() => []);
          if (ownedEth.some((w) => w.toLowerCase() === meta.ethWalletAddress)) {
            await prisma.user
              .update({
                where: { id: existing.id },
                data: { ethWalletAddress: meta.ethWalletAddress },
              })
              .catch(() => null);
          }
        }
        continue;
      }

      try {
        const created = await prisma.user.create({
          data: {
            privyDid,
            humanityTier: HUMANITY_TIER_PRIVY_AUTH,
          },
          select: { id: true },
        });
        userIdByPrivyDid.set(privyDid, created.id);
        if (meta.username) {
          await prisma.user
            .update({ where: { id: created.id }, data: { username: meta.username } })
            .catch(() => null);
        }
        if (
          meta.walletAddress &&
          (await verifyPrivyUserOwnsSolanaWallet(privyDid, meta.walletAddress).catch(() => false))
        ) {
          await prisma.user
            .update({ where: { id: created.id }, data: { walletAddress: meta.walletAddress } })
            .catch(() => null);
        }
        if (meta.ethWalletAddress) {
          const ownedEth = await getPrivyUserEthWallets(privyDid).catch(() => []);
          if (ownedEth.some((w) => w.toLowerCase() === meta.ethWalletAddress)) {
            await prisma.user
              .update({ where: { id: created.id }, data: { ethWalletAddress: meta.ethWalletAddress } })
              .catch(() => null);
          }
        }
      } catch {
        const raced = await prisma.user
          .findUnique({ where: { privyDid }, select: { id: true } })
          .catch(() => null);
        if (raced) userIdByPrivyDid.set(privyDid, raced.id);
      }
    }
  }

  let syncedBoards = 0;
  for (const b of boards) {
    const rawKey = typeof b.topicKey === "string" ? b.topicKey.trim() : "";
    if (!rawKey || rawKey.length > 160) continue;
    // Enforce namespace prefix `<appId>:` so L2 apps cannot overwrite each other's boards
    const prefixedKey = rawKey.toLowerCase().startsWith(`${appId}:`)
      ? rawKey
      : `${appId}:${rawKey}`;
    let topicKey = normalizeTopicKey("board", prefixedKey);
    let canonicalBoardLabel: string | undefined;
    if (topicKey.startsWith("topnews:")) {
      const boardInfo = resolveTopNewsBoardInfo(topicKey.slice("topnews:".length));
      if (boardInfo) {
        topicKey = normalizeTopicKey("board", `topnews:${boardInfo.categoryTag}`);
        canonicalBoardLabel = boardInfo.categoryTag;
      }
    }
    const label =
      typeof b.label === "string" && b.label.trim()
        ? b.label.trim().slice(0, 120)
        : canonicalBoardLabel;

    const pool = await ensurePrizePool("board", topicKey, label);

    const dedupedByIdentity = new Map<string, ExternalRankingEntry>();
    if (Array.isArray(b.entries)) {
      for (const raw of b.entries.slice(0, MAX_ENTRIES_PER_BOARD)) {
        if (!raw || typeof raw !== "object") continue;
        const e = raw as Record<string, unknown>;
        const rawScore = Number(e.score);
        if (!Number.isFinite(rawScore) || rawScore <= 0) continue;
        const roundedScore = Math.min(MAX_SAFE_SCORE, Math.round(rawScore));
        if (roundedScore <= 0) continue;
        const privyDid =
          typeof e.privyDid === "string" && e.privyDid.trim() ? e.privyDid.trim() : null;
        const walletAddress =
          typeof e.walletAddress === "string" && isValidSolanaAddress(e.walletAddress.trim())
            ? e.walletAddress.trim()
            : null;
        const ethWalletAddress =
          typeof e.ethWalletAddress === "string" && isValidEthAddress(e.ethWalletAddress.trim())
            ? e.ethWalletAddress.trim().toLowerCase()
            : null;
        const username =
          typeof e.username === "string" && e.username.trim()
            ? e.username.trim().slice(0, 80)
            : null;
        const resolvedUserId = privyDid ? (userIdByPrivyDid.get(privyDid) ?? null) : null;
        const identityKey = resolvedUserId
          ? `u:${resolvedUserId}`
          : privyDid
            ? `p:${privyDid}`
            : walletAddress
              ? `w:${walletAddress}`
              : null;
        if (!identityKey) continue;

        const candidate: ExternalRankingEntry = {
          ...(resolvedUserId ? { userId: resolvedUserId } : {}),
          ...(privyDid ? { privyDid } : {}),
          ...(walletAddress ? { walletAddress } : {}),
          ...(ethWalletAddress ? { ethWalletAddress } : {}),
          ...(username ? { username } : {}),
          score: roundedScore,
          postCount: Math.min(100_000, Math.max(0, Math.floor(Number(e.postCount) || 0))),
          commentCount: Math.min(100_000, Math.max(0, Math.floor(Number(e.commentCount) || 0))),
          ...(typeof e.og69Verified === "boolean" ? { og69Verified: e.og69Verified } : {}),
          ...(typeof e.reputationUsdc === "number" && Number.isFinite(e.reputationUsdc)
            ? { reputationUsdc: e.reputationUsdc }
            : {}),
        };
        const existingEntry = dedupedByIdentity.get(identityKey);
        if (!existingEntry || candidate.score > existingEntry.score) {
          dedupedByIdentity.set(identityKey, candidate);
        }
      }
    }
    const cleanEntries = Array.from(dedupedByIdentity.values());

    await prisma.poolExternalRanking.upsert({
      where: { poolId_epochDate: { poolId: pool.id, epochDate } },
      create: {
        poolId: pool.id,
        appId,
        epochDate,
        entries: cleanEntries as unknown as Prisma.InputJsonValue,
      },
      update: {
        appId,
        entries: cleanEntries as unknown as Prisma.InputJsonValue,
      },
    });
    syncedBoards += 1;
  }

  return NextResponse.json({
    ok: true,
    appId,
    epochDate,
    syncedBoards,
  });
}
