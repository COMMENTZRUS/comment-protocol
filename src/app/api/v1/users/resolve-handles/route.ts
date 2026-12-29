import { after, NextRequest, NextResponse } from "next/server";
import { createHash, timingSafeEqual } from "node:crypto";
import { prisma } from "@/lib/prisma";
import * as privy from "@/lib/privy";
import {
  PayloadTooLargeError,
  readRequestTextWithLimit,
} from "@/lib/protocol/request-body";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";
import { getRedis } from "@/lib/redis";

export const dynamic = "force-dynamic";

const MIN_L2_SYNC_SECRET_LENGTH = 24;
const MAX_REQUEST_BODY_BYTES = 32 * 1024;
const MAX_IDENTIFIERS_PER_TYPE = 50;
const MAX_PRIVY_FALLBACK_PER_TYPE = 10;
const RESOLVE_HANDLES_RATE_LIMIT = 60;
const HANDLE_CACHE_TTL_SEC = 5 * 60; // 5 minutes
const HANDLE_CACHE_TTL_MS = HANDLE_CACHE_TTL_SEC * 1000;
const HANDLE_L1_HYDRATION_TTL_MS = Math.min(60_000, Math.floor(HANDLE_CACHE_TTL_MS / 4));
const HANDLE_CACHE_MAX_ENTRIES = 5_000;
const REDIS_BATCH_CHUNK_SIZE = 100;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

type CachedHandleEntry = {
  username: string | null;
  expiresAt: number;
};

const handleMemoryCache = new Map<string, CachedHandleEntry>();

function emailHandleCacheKey(normalizedEmail: string): string {
  const digest = createHash("sha256")
    .update(normalizedEmail, "utf8")
    .digest("hex")
    .slice(0, 32);
  return `resolve-handles:v1:email:${digest}`;
}

function walletHandleCacheKey(wallet: string): string {
  const normalized =
    wallet.startsWith("0x") || wallet.startsWith("0X") ? wallet.toLowerCase() : wallet;
  const digest = createHash("sha256")
    .update(normalized, "utf8")
    .digest("hex")
    .slice(0, 32);
  return `resolve-handles:v1:wallet:${digest}`;
}

function setL1HandleCache(
  cacheKey: string,
  username: string | null,
  ttlMs = HANDLE_CACHE_TTL_MS,
): void {
  const now = Date.now();
  if (handleMemoryCache.size >= HANDLE_CACHE_MAX_ENTRIES) {
    for (const [k, v] of handleMemoryCache) {
      if (v.expiresAt <= now) handleMemoryCache.delete(k);
    }
    while (handleMemoryCache.size >= HANDLE_CACHE_MAX_ENTRIES) {
      const oldest = handleMemoryCache.keys().next().value;
      if (oldest === undefined) break;
      handleMemoryCache.delete(oldest);
    }
  }
  handleMemoryCache.delete(cacheKey);
  handleMemoryCache.set(cacheKey, {
    username,
    expiresAt: now + ttlMs,
  });
}

async function readHandlesFromCache(
  keys: string[],
): Promise<Map<string, string | null>> {
  const hits = new Map<string, string | null>();
  if (keys.length === 0) return hits;

  const now = Date.now();
  const l1Misses: string[] = [];

  for (const key of keys) {
    const entry = handleMemoryCache.get(key);
    if (entry) {
      if (entry.expiresAt > now) {
        hits.set(key, entry.username);
        continue;
      }
      handleMemoryCache.delete(key);
    }
    l1Misses.push(key);
  }

  if (l1Misses.length === 0) return hits;

  const redis = getRedis();
  if (!redis) return hits;

  try {
    const values: Array<string | null> = [];
    for (let start = 0; start < l1Misses.length; start += REDIS_BATCH_CHUNK_SIZE) {
      const chunk = l1Misses.slice(start, start + REDIS_BATCH_CHUNK_SIZE);
      const chunkValues = await redis.mget(...chunk);
      values.push(...chunkValues);
    }
    for (let i = 0; i < l1Misses.length; i += 1) {
      const raw = values[i];
      if (!raw) continue;
      try {
        const parsed = JSON.parse(raw) as { username?: unknown };
        if (
          parsed &&
          typeof parsed === "object" &&
          (parsed.username === null || typeof parsed.username === "string")
        ) {
          const username =
            typeof parsed.username === "string" && parsed.username.trim()
              ? parsed.username.trim()
              : null;
          setL1HandleCache(l1Misses[i], username, HANDLE_L1_HYDRATION_TTL_MS);
          hits.set(l1Misses[i], username);
        }
      } catch {
        /* ignore malformed cache entry */
      }
    }
  } catch {
    /* optional distributed cache */
  }

  return hits;
}

async function writeHandlesToCache(
  entries: Array<{ key: string; username: string | null }>,
): Promise<void> {
  if (entries.length === 0) return;
  for (const entry of entries) {
    setL1HandleCache(entry.key, entry.username);
  }
  const redis = getRedis();
  if (!redis) return;
  try {
    for (let start = 0; start < entries.length; start += REDIS_BATCH_CHUNK_SIZE) {
      const chunk = entries.slice(start, start + REDIS_BATCH_CHUNK_SIZE);
      const pipe = redis.pipeline();
      for (const entry of chunk) {
        pipe.set(
          entry.key,
          JSON.stringify({ username: entry.username }),
          "EX",
          HANDLE_CACHE_TTL_SEC,
        );
      }
      await pipe.exec();
    }
  } catch {
    /* optional distributed cache */
  }
}

function sha256Digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/**
 * H-V4-29: Authenticate strictly against dedicated >=24-char L2 sync / admin secrets
 * (never accepting CRON_SECRET via verifyCronBearer fallback).
 */
function verifyL2SyncBearer(authorization: string | null): boolean {
  const customSecrets = [
    process.env.L2_RANKING_SYNC_SECRET?.trim(),
    process.env.L2_SYNC_SECRET?.trim(),
    process.env.TOPNEWS_L2_SYNC_SECRET?.trim(),
    process.env.PROTOCOL_ADMIN_SECRET?.trim(),
  ].filter((s): s is string => Boolean(s && s.length >= MIN_L2_SYNC_SECRET_LENGTH));

  if (customSecrets.length === 0) return false;
  if (!authorization) return false;
  const match = /^Bearer\s+(.+)$/i.exec(authorization.trim());
  const token = match?.[1]?.trim();
  if (!token) return false;

  const presented = sha256Digest(token);
  for (const secret of customSecrets) {
    if (timingSafeEqual(presented, sha256Digest(secret))) {
      return true;
    }
  }
  return false;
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

  const rl = await checkRateLimit(
    `v1:resolve-handles:${getClientIp(req)}`,
    RESOLVE_HANDLES_RATE_LIMIT,
    60,
  );
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds);
  }

  let body: { emails?: unknown; wallets?: unknown };
  try {
    const rawText = await readRequestTextWithLimit(req, MAX_REQUEST_BODY_BYTES);
    body = JSON.parse(rawText) as { emails?: unknown; wallets?: unknown };
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      return NextResponse.json({ error: "Request body too large" }, { status: 413 });
    }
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

  // 0. Unified Redis + L1 Map cache lookup (5-min TTL for both resolved handles and negative misses)
  const emailKeyByValue = new Map(emails.map((e) => [e, emailHandleCacheKey(e)]));
  const walletKeyByValue = new Map(wallets.map((w) => [w, walletHandleCacheKey(w)]));
  const allCacheKeys = Array.from(
    new Set([...emailKeyByValue.values(), ...walletKeyByValue.values()]),
  );
  const cacheHits = await readHandlesFromCache(allCacheKeys);

  const uncachedEmails: string[] = [];
  for (const email of emails) {
    const key = emailKeyByValue.get(email)!;
    if (cacheHits.has(key)) {
      const cachedHandle = cacheHits.get(key);
      if (cachedHandle) byEmail[email] = cachedHandle;
    } else {
      uncachedEmails.push(email);
    }
  }

  const uncachedWallets: string[] = [];
  for (const wallet of wallets) {
    const key = walletKeyByValue.get(wallet)!;
    if (cacheHits.has(key)) {
      const cachedHandle = cacheHits.get(key);
      if (cachedHandle) byWallet[wallet] = cachedHandle;
    } else {
      uncachedWallets.push(wallet);
    }
  }

  if (uncachedEmails.length === 0 && uncachedWallets.length === 0) {
    return NextResponse.json({ ok: true, byEmail, byWallet });
  }

  const emailsToBackfill: Array<{ userId: string; email: string }> = [];
  let privyConfigured = true;
  try {
    if (typeof privy.isPrivyApiConfigured === "function") {
      privyConfigured = privy.isPrivyApiConfigured();
    }
  } catch {
    privyConfigured = true;
  }

  // 1. H-V4-08 / H-4: Consult Privy's verified email directory FIRST using tri-state lookup
  //    so transient Privy outages never poison negative caches.
  const privyCandidateEmails = uncachedEmails.slice(0, MAX_PRIVY_FALLBACK_PER_TYPE);
  const definitiveNegativePrivyEmails = new Set<string>();
  if (privyCandidateEmails.length > 0) {
    const emailDids = await Promise.all(
      privyCandidateEmails.map(async (email) => {
        if (typeof privy.findPrivyDidsByEmailDetailed === "function") {
          const res = await privy.findPrivyDidsByEmailDetailed(email);
          return { email, dids: res.dids, status: res.status };
        }
        try {
          const dids = await privy.findPrivyDidsByEmail(email);
          return {
            email,
            dids,
            status: dids.length > 0 ? ("ok" as const) : ("not_found" as const),
          };
        } catch {
          return { email, dids: [] as string[], status: "transient_error" as const };
        }
      }),
    );
    const didSet = new Set<string>();
    for (const r of emailDids) {
      if (r.status === "not_found") {
        definitiveNegativePrivyEmails.add(r.email);
      }
      for (const did of r.dids) didSet.add(did);
    }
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
          emailVerifiedAt: true,
        },
      });
      const userByDid = new Map(privyUsers.map((u) => [u.privyDid, u]));
      for (const { email, dids, status } of emailDids) {
        if (!dids.length) continue;
        const matched = dids
          .map((d) => userByDid.get(d))
          .find((u) => Boolean(u?.username?.trim()));
        const uname = matched?.username?.trim();
        if (uname) {
          byEmail[email] = uname;
          if (
            matched &&
            (matched.email?.trim().toLowerCase() !== email || !matched.emailVerifiedAt)
          ) {
            emailsToBackfill.push({ userId: matched.id, email });
          }
        } else if (status === "ok") {
          // Privy found DIDs definitively, and none have a username in Postgres.
          definitiveNegativePrivyEmails.add(email);
        }
      }
    }
  }

  // 2. Postgres lookup for remaining unresolved emails (RESTRICTED STRICTLY to verified
  //    `emailVerifiedAt != null`) plus Solana / lowercase EVM wallets.
  const remainingEmails = uncachedEmails.filter((e) => !byEmail[e]);
  const orFilters: Array<Record<string, unknown>> = [];
  for (const email of remainingEmails) {
    orFilters.push({
      email: { equals: email, mode: "insensitive" },
      emailVerifiedAt: { not: null },
    });
  }
  if (uncachedWallets.length > 0) {
    const solWallets = uncachedWallets.filter(
      (w) => !w.startsWith("0x") && !w.startsWith("0X"),
    );
    const ethWalletsLower = Array.from(
      new Set(
        uncachedWallets
          .filter((w) => w.startsWith("0x") || w.startsWith("0X"))
          .map((w) => w.toLowerCase()),
      ),
    );
    if (solWallets.length > 0) {
      orFilters.push({ walletAddress: { in: solWallets } });
    }
    if (ethWalletsLower.length > 0) {
      orFilters.push({ ethWalletAddress: { in: ethWalletsLower } });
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
        emailVerifiedAt: true,
        walletAddress: true,
        ethWalletAddress: true,
        username: true,
      },
      take: 100,
    });

    for (const u of dbMatches) {
      const uname = u.username?.trim();
      if (!uname) continue;
      if (u.email && u.emailVerifiedAt) {
        const lower = u.email.trim().toLowerCase();
        if (remainingEmails.includes(lower) && !byEmail[lower]) {
          byEmail[lower] = uname;
        }
      }
      if (u.walletAddress && uncachedWallets.includes(u.walletAddress)) {
        byWallet[u.walletAddress] = uname;
      }
      if (u.ethWalletAddress) {
        const lowerEth = u.ethWalletAddress.toLowerCase();
        for (const w of uncachedWallets) {
          if (w.toLowerCase() === lowerEth) {
            byWallet[w] = uname;
          }
        }
      }
    }
  }

  // 3. Fallback via Privy directory for unresolved wallets (tri-state to avoid negative cache poisoning, H-4).
  const unresolvedWallets = uncachedWallets
    .filter((w) => !byWallet[w])
    .slice(0, MAX_PRIVY_FALLBACK_PER_TYPE);
  const definitiveNegativePrivyWallets = new Set<string>();

  if (unresolvedWallets.length > 0) {
    const walletDids = await Promise.all(
      unresolvedWallets.map(async (wallet) => {
        if (typeof privy.findPrivyDidByWalletDetailed === "function") {
          const res = await privy.findPrivyDidByWalletDetailed(wallet);
          return { wallet, did: res.did, status: res.status };
        }
        try {
          const did = await privy.findPrivyDidByWallet(wallet);
          return {
            wallet,
            did,
            status: did ? ("ok" as const) : ("not_found" as const),
          };
        } catch {
          return { wallet, did: null as string | null, status: "transient_error" as const };
        }
      }),
    );
    const didSet = new Set<string>();
    for (const r of walletDids) {
      if (r.status === "not_found") {
        definitiveNegativePrivyWallets.add(r.wallet);
      }
      if (r.did) didSet.add(r.did);
    }

    if (didSet.size > 0) {
      const privyUsers = await prisma.user.findMany({
        where: {
          privyDid: { in: Array.from(didSet) },
          username: { not: null },
        },
        select: {
          privyDid: true,
          username: true,
        },
      });
      const userByDid = new Map(privyUsers.map((u) => [u.privyDid, u]));
      for (const { wallet, did, status } of walletDids) {
        if (!did) continue;
        const matched = userByDid.get(did);
        const uname = matched?.username?.trim();
        if (uname) {
          byWallet[wallet] = uname;
        } else if (status === "ok") {
          definitiveNegativePrivyWallets.add(wallet);
        }
      }
    }
  }

  // 4. Populate unified Redis + L1 cache for resolved handles and ONLY definitive negative misses (H-4).
  const cacheWrites: Array<{ key: string; username: string | null }> = [];
  const queuedKeys = new Set<string>();
  const queueCacheWrite = (key: string, username: string | null) => {
    if (queuedKeys.has(key)) return;
    queuedKeys.add(key);
    cacheWrites.push({ key, username });
  };

  for (const email of uncachedEmails) {
    const resolved = byEmail[email] ?? null;
    if (resolved !== null || definitiveNegativePrivyEmails.has(email) || !privyConfigured) {
      queueCacheWrite(emailKeyByValue.get(email)!, resolved);
    }
  }
  for (const wallet of uncachedWallets) {
    const resolved = byWallet[wallet] ?? null;
    if (resolved !== null || definitiveNegativePrivyWallets.has(wallet) || !privyConfigured) {
      queueCacheWrite(walletKeyByValue.get(wallet)!, resolved);
    }
  }
  await writeHandlesToCache(cacheWrites);

  // M-V4-37: Wrap post-response DB backfills in Next.js `after()` so Vercel lambdas
  // do not drop the write on response completion.
  if (emailsToBackfill.length > 0) {
    const runBackfill = async () => {
      const now = new Date();
      await Promise.allSettled(
        emailsToBackfill.map(({ userId, email }) =>
          prisma.user.update({
            where: { id: userId },
            data: { email, emailVerifiedAt: now },
          }),
        ),
      );
    };
    try {
      after(runBackfill);
    } catch {
      void runBackfill();
    }
  }

  return NextResponse.json({ ok: true, byEmail, byWallet });
}
