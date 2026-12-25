import { NextRequest, NextResponse } from "next/server";
import { createHash, timingSafeEqual } from "node:crypto";
import { prisma } from "@/lib/prisma";
import { getCronSecrets, verifyCronBearer } from "@/lib/cron-auth";
import { findPrivyDidsByEmail, findPrivyDidByWallet } from "@/lib/privy";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";

const MAX_IDENTIFIERS_PER_TYPE = 50;
const MAX_PRIVY_FALLBACK_PER_TYPE = 10;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function sha256Digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function verifyL2SyncBearer(authorization: string | null): boolean {
  const customSecrets = [
    process.env.L2_RANKING_SYNC_SECRET?.trim(),
    process.env.PROTOCOL_ADMIN_SECRET?.trim(),
    ...getCronSecrets(),
  ].filter((s): s is string => Boolean(s && s.length >= 16));

  if (customSecrets.length === 0) return false;
  if (!authorization || !authorization.startsWith("Bearer ")) return false;
  const token = authorization.slice(7).trim();
  if (!token) return false;

  const presented = sha256Digest(token);
  for (const secret of customSecrets) {
    if (timingSafeEqual(presented, sha256Digest(secret))) {
      return true;
    }
  }
  return verifyCronBearer(authorization);
}

/**
 * POST /api/v1/users/resolve-handles
 * Server-to-server authenticated endpoint allowing trusted L2 apps (ratemyvideo.xyz, ratemy.music, TopNews)
 * to resolve Comment Protocol public usernames from verified emails or wallet addresses without
 * exposing an unauthenticated email-enumeration surface.
 */
export async function POST(req: NextRequest) {
  if (!verifyL2SyncBearer(req.headers.get("authorization"))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const rl = await checkRateLimit(`v1:resolve-handles:${getClientIp(req)}`, 120, 60);
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds);
  }

  let body: { emails?: unknown; wallets?: unknown };
  try {
    body = (await req.json()) as { emails?: unknown; wallets?: unknown };
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const emails = Array.isArray(body?.emails)
    ? Array.from(
        new Set(
          body.emails
            .filter((e): e is string => typeof e === "string")
            .map((e) => e.trim().toLowerCase())
            .filter((e) => e.length <= 254 && EMAIL_RE.test(e)),
        ),
      ).slice(0, MAX_IDENTIFIERS_PER_TYPE)
    : [];

  const wallets = Array.isArray(body?.wallets)
    ? Array.from(
        new Set(
          body.wallets
            .filter((w): w is string => typeof w === "string")
            .map((w) => w.trim())
            .filter((w) => w.length >= 20 && w.length <= 64),
        ),
      ).slice(0, MAX_IDENTIFIERS_PER_TYPE)
    : [];

  const byEmail: Record<string, string> = {};
  const byWallet: Record<string, string> = {};

  if (emails.length === 0 && wallets.length === 0) {
    return NextResponse.json({ ok: true, byEmail, byWallet });
  }

  // 1. Fast Postgres lookup by email, Solana wallet, or EVM wallet
  const orFilters: Array<Record<string, unknown>> = [];
  for (const email of emails) {
    orFilters.push({ email: { equals: email, mode: "insensitive" } });
  }
  if (wallets.length > 0) {
    orFilters.push({ walletAddress: { in: wallets } });
    for (const wallet of wallets) {
      if (wallet.startsWith("0x")) {
        orFilters.push({ ethWalletAddress: { equals: wallet, mode: "insensitive" } });
      }
    }
  }

  if (orFilters.length > 0) {
    const dbMatches = await prisma.user.findMany({
      where: {
        username: { not: null },
        OR: orFilters,
      },
      select: {
        email: true,
        walletAddress: true,
        ethWalletAddress: true,
        username: true,
      },
      take: 100,
    });

    for (const u of dbMatches) {
      const uname = u.username?.trim();
      if (!uname) continue;
      if (u.email) {
        const lower = u.email.trim().toLowerCase();
        if (emails.includes(lower)) byEmail[lower] = uname;
      }
      if (u.walletAddress && wallets.includes(u.walletAddress)) {
        byWallet[u.walletAddress] = uname;
      }
      if (u.ethWalletAddress) {
        const lowerEth = u.ethWalletAddress.toLowerCase();
        for (const w of wallets) {
          if (w.toLowerCase() === lowerEth) {
            byWallet[w] = uname;
          }
        }
      }
    }
  }

  // 2. Fallback via Comment Protocol's Privy directory for users who signed in with Privy
  //    but never manually saved their email column in /api/me.
  const unresolvedEmails = emails
    .filter((e) => !byEmail[e])
    .slice(0, MAX_PRIVY_FALLBACK_PER_TYPE);
  const unresolvedWallets = wallets
    .filter((w) => !byWallet[w])
    .slice(0, MAX_PRIVY_FALLBACK_PER_TYPE);

  if (unresolvedEmails.length > 0 || unresolvedWallets.length > 0) {
    const [emailDids, walletDids] = await Promise.all([
      Promise.all(
        unresolvedEmails.map(async (email) => ({
          email,
          dids: await findPrivyDidsByEmail(email),
        })),
      ),
      Promise.all(
        unresolvedWallets.map(async (wallet) => ({
          wallet,
          did: await findPrivyDidByWallet(wallet),
        })),
      ),
    ]);

    const didSet = new Set<string>();
    for (const r of emailDids) {
      for (const did of r.dids) didSet.add(did);
    }
    for (const r of walletDids) if (r.did) didSet.add(r.did);

    if (didSet.size > 0) {
      const privyUsers = await prisma.user.findMany({
        where: {
          privyDid: { in: Array.from(didSet) },
          username: { not: null },
        },
        select: {
          id: true,
          privyDid: true,
          username: true,
          email: true,
        },
      });
      const userByDid = new Map(privyUsers.map((u) => [u.privyDid, u]));

      for (const { email, dids } of emailDids) {
        if (!dids.length) continue;
        const matched = dids.map((d) => userByDid.get(d)).find((u) => Boolean(u?.username?.trim()));
        const uname = matched?.username?.trim();
        if (uname) {
          byEmail[email] = uname;
          // Backfill email on Prisma User if empty so future lookups hit Postgres directly
          if (matched && !matched.email) {
            void prisma.user
              .update({
                where: { id: matched.id },
                data: { email },
              })
              .catch(() => {});
          }
        }
      }

      for (const { wallet, did } of walletDids) {
        if (!did) continue;
        const matched = userByDid.get(did);
        const uname = matched?.username?.trim();
        if (uname) {
          byWallet[wallet] = uname;
        }
      }
    }
  }

  return NextResponse.json({ ok: true, byEmail, byWallet });
}
