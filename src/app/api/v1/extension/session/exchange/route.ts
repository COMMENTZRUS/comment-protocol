import { createHash } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import {
  buildExtensionCodeExchangePopMessage,
  EXT_SESSION_POP_WINDOW_MS,
  signExtensionSessionToken,
} from "@/lib/extension-session";
import { isValidSolanaPubkey, verifyEd25519Strict } from "@/lib/protocol/signature";
import { syncMissingUserWalletsFromPrivy } from "@/lib/protocol/service";
import { v1CorsHeaders, v1CorsPreflight, withV1Cors } from "@/lib/protocol/cors";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";
import { getRedis } from "@/lib/redis";

export const dynamic = "force-dynamic";

const CODE_HEX_RE = /^[a-f0-9]{16,128}$/i;
const POP_NONCE_TTL_SECONDS = 10 * 60; // 10 minutes (covers ±5 min PoP window)
const POP_NONCE_TTL_MS = POP_NONCE_TTL_SECONDS * 1000;
const POP_NONCE_MEMORY_MAX = 5_000;

const popNonceMemoryCache = new Map<string, number>();

export async function OPTIONS(req: NextRequest) {
  return v1CorsPreflight(req);
}

function parsePopTimestampMs(raw: string): number {
  if (/^\d+$/.test(raw)) {
    const n = Number(raw);
    return Number.isFinite(n) ? n : NaN;
  }
  return Date.parse(raw);
}

async function claimPopNonce(extPubkey: string, nonce: string): Promise<boolean> {
  const digest = createHash("sha256")
    .update(`exchange:${extPubkey}:${nonce}`, "utf8")
    .digest("hex");
  const redisKey = `ext-session:pop-nonce:${digest}`;

  const redis = getRedis();
  if (redis) {
    try {
      const res = await redis.set(redisKey, "1", "EX", POP_NONCE_TTL_SECONDS, "NX");
      return res === "OK";
    } catch {
      /* fallback to bounded in-memory deduplication */
    }
  }

  const now = Date.now();
  const existingExp = popNonceMemoryCache.get(digest);
  if (existingExp !== undefined && existingExp > now) {
    return false;
  }

  if (popNonceMemoryCache.size >= POP_NONCE_MEMORY_MAX) {
    for (const [k, exp] of popNonceMemoryCache) {
      if (exp <= now) {
        popNonceMemoryCache.delete(k);
      }
    }
    while (popNonceMemoryCache.size >= POP_NONCE_MEMORY_MAX) {
      const oldestKey = popNonceMemoryCache.keys().next().value;
      if (oldestKey === undefined) break;
      popNonceMemoryCache.delete(oldestKey);
    }
  }

  // L-1: Delete before set for proper LRU refresh.
  popNonceMemoryCache.delete(digest);
  popNonceMemoryCache.set(digest, now + POP_NONCE_TTL_MS);
  return true;
}

async function checkExtPubkeyCollision(
  user: { id: string; walletAddress: string | null },
  extPubkey: string,
): Promise<string | null> {
  const existingWalletOwner = await prisma.user.findUnique({
    where: { walletAddress: extPubkey },
    select: { id: true },
  });
  if (existingWalletOwner && existingWalletOwner.id !== user.id) {
    return "This public key is already linked to another account.";
  }

  const nullableOwnerConflict =
    user.walletAddress === extPubkey
      ? { userId: { not: null }, NOT: { userId: user.id } }
      : { OR: [{ userId: null }, { userId: { not: user.id } }] };

  const [
    conflictingComment,
    conflictingVote,
    conflictingStake,
    conflictingNote,
  ] = await Promise.all([
    prisma.protocolComment.findFirst({
      where: { authorWallet: extPubkey, ...nullableOwnerConflict },
      select: { id: true },
    }),
    prisma.protocolCommentVote.findFirst({
      where: { voterWallet: extPubkey, userId: { not: user.id } },
      select: { id: true },
    }),
    prisma.protocolStakedClaim.findFirst({
      where: { stakerWallet: extPubkey, ...nullableOwnerConflict },
      select: { id: true },
    }),
    prisma.protocolCommunityNote.findFirst({
      where: { authorWallet: extPubkey, ...nullableOwnerConflict },
      select: { id: true },
    }),
  ]);

  if (conflictingComment || conflictingVote || conflictingStake || conflictingNote) {
    return "This public key is already associated with another account.";
  }
  return null;
}

export async function POST(req: NextRequest) {
  const origin = req.headers.get("origin");
  try {
    const rl = await checkRateLimit(`ext-session-exchange:${getClientIp(req)}`, 20, 60, {
      failClosed: true,
    });
    if (!rl.allowed) {
      return rateLimitResponse(rl.retryAfterSeconds, v1CorsHeaders(origin));
    }

    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return withV1Cors(
        NextResponse.json({ error: "Invalid JSON" }, { status: 400 }),
        origin,
      );
    }

    const bodyObj =
      typeof body === "object" && body !== null
        ? (body as Record<string, unknown>)
        : {};

    const code = typeof bodyObj.code === "string" ? bodyObj.code.trim() : "";
    const state = typeof bodyObj.state === "string" ? bodyObj.state.trim() : "";
    const extPubkey =
      typeof bodyObj.extPubkey === "string" ? bodyObj.extPubkey.trim() : "";
    const popSignature =
      typeof bodyObj.popSignature === "string" ? bodyObj.popSignature.trim() : "";
    const popTimestamp =
      typeof bodyObj.popTimestamp === "string"
        ? bodyObj.popTimestamp.trim()
        : typeof bodyObj.popTimestamp === "number" && Number.isFinite(bodyObj.popTimestamp)
          ? String(bodyObj.popTimestamp)
          : "";
    const popNonce =
      typeof bodyObj.popNonce === "string" ? bodyObj.popNonce.trim() : "";

    if (!code || !CODE_HEX_RE.test(code)) {
      return withV1Cors(
        NextResponse.json({ error: "Valid authorization code is required." }, { status: 400 }),
        origin,
      );
    }

    if (state.length < 16 || state.length > 128 || /[\r\n\0]/.test(state)) {
      return withV1Cors(
        NextResponse.json(
          { error: "Valid state parameter (16–128 characters) is required." },
          { status: 400 },
        ),
        origin,
      );
    }

    if (!isValidSolanaPubkey(extPubkey)) {
      return withV1Cors(
        NextResponse.json(
          { error: "Valid Ed25519 public key (extPubkey) is required." },
          { status: 400 },
        ),
        origin,
      );
    }

    if (
      !popSignature ||
      !popTimestamp ||
      /[\r\n\0]/.test(popTimestamp) ||
      popNonce.length < 8 ||
      popNonce.length > 128 ||
      /[\r\n\0]/.test(popNonce)
    ) {
      return withV1Cors(
        NextResponse.json(
          { error: "Proof-of-possession requires popSignature, popTimestamp, and popNonce." },
          { status: 400 },
        ),
        origin,
      );
    }

    const tsMs = parsePopTimestampMs(popTimestamp);
    if (!Number.isFinite(tsMs) || Math.abs(Date.now() - tsMs) > EXT_SESSION_POP_WINDOW_MS) {
      return withV1Cors(
        NextResponse.json(
          { error: "Proof-of-possession timestamp is outside the allowed window." },
          { status: 400 },
        ),
        origin,
      );
    }

    const popMessage = buildExtensionCodeExchangePopMessage({
      code,
      extPubkey,
      state,
      timestamp: popTimestamp,
      nonce: popNonce,
    });
    if (!verifyEd25519Strict(popMessage, popSignature, extPubkey)) {
      return withV1Cors(
        NextResponse.json(
          { error: "Invalid Ed25519 proof-of-possession signature for extPubkey." },
          { status: 401 },
        ),
        origin,
      );
    }

    const nonceClaimed = await claimPopNonce(extPubkey, popNonce);
    if (!nonceClaimed) {
      return withV1Cors(
        NextResponse.json(
          { error: "Proof-of-possession nonce has already been used." },
          { status: 409 },
        ),
        origin,
      );
    }

    const codeHash = createHash("sha256").update(code, "utf8").digest("hex");
    const now = new Date();
    const consumed = await prisma.extensionAuthCode.updateMany({
      where: {
        codeHash,
        state,
        extPubkey,
        usedAt: null,
        expiresAt: { gt: now },
      },
      data: { usedAt: now },
    });

    if (consumed.count !== 1) {
      return withV1Cors(
        NextResponse.json(
          { error: "Authorization code is invalid, expired, or already used." },
          { status: 401 },
        ),
        origin,
      );
    }

    const authCode = await prisma.extensionAuthCode.findUnique({
      where: { codeHash },
      include: { user: true },
    });
    if (!authCode?.user) {
      return withV1Cors(
        NextResponse.json({ error: "Account not found." }, { status: 401 }),
        origin,
      );
    }

    const user = authCode.user;
    const collisionError = await checkExtPubkeyCollision(user, extPubkey);
    if (collisionError) {
      return withV1Cors(
        NextResponse.json({ error: collisionError }, { status: 409 }),
        origin,
      );
    }

    let syncedSol = user.walletAddress;
    let syncedEth = user.ethWalletAddress;
    if (!syncedSol || !syncedEth) {
      const synced = await syncMissingUserWalletsFromPrivy(
        user.id,
        user.privyDid,
        syncedSol,
        syncedEth,
      ).catch(() => ({ walletAddress: syncedSol, ethWalletAddress: syncedEth }));
      syncedSol = synced.walletAddress;
      syncedEth = synced.ethWalletAddress;
    }

    const { token, expiresAt } = signExtensionSessionToken({
      userId: user.id,
      privyDid: user.privyDid,
      extPubkey,
      sessionKind: "extension",
      scope: "protocol",
      ver: user.extSessionVersion ?? 0,
    });

    return withV1Cors(
      NextResponse.json({
        ok: true,
        sessionToken: token,
        expiresAt,
        userId: user.id,
        username: user.username,
        accountWallet: syncedSol,
        ethWalletAddress: syncedEth,
        user: {
          id: user.id,
          username: user.username,
          walletAddress: syncedSol,
          ethWalletAddress: syncedEth,
          karma: user.karma,
        },
      }),
      origin,
    );
  } catch (err) {
    console.error("[api/v1/extension/session/exchange] error:", err);
    return withV1Cors(
      NextResponse.json(
        { error: "Could not exchange extension authorization code." },
        { status: 500 },
      ),
      origin,
    );
  }
}
