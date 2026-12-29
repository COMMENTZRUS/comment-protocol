import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { getRedis } from "@/lib/redis";

export const DAILY_CUTOFF_UTC_HOUR = 8;
export const PST_OFFSET_MS = DAILY_CUTOFF_UTC_HOUR * 60 * 60 * 1000;
export const DAY_MS = 24 * 60 * 60 * 1000;

export interface UserStreakSummary {
  currentStreak: number;
  longestStreak: number;
  activeToday: boolean;
  activeDaysTotal: number;
}

const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * Map any timestamp (Date, ISO string, or unix ms) into its UTC 'YYYY-MM-DD' date key.
 * If already a 'YYYY-MM-DD' string, returns it unchanged after validation.
 */
export function toUtcDateKey(input: Date | string | number): string | null {
  if (typeof input === "string") {
    const trimmed = input.trim();
    const m = DATE_ONLY_RE.exec(trimmed);
    if (m) {
      const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
      return Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 10) : null;
    }
  }
  const ms =
    input instanceof Date
      ? input.getTime()
      : typeof input === "number"
        ? input
        : Date.parse(input);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * Map any timestamp into its TopNews PST daily epoch date ('YYYY-MM-DD', 08:00 UTC cutoff).
 */
export function epochDateForTimestamp(
  input: Date | string | number,
): string | null {
  if (typeof input === "string") {
    const trimmed = input.trim();
    const m = DATE_ONLY_RE.exec(trimmed);
    if (m) {
      const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
      return Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 10) : null;
    }
  }
  const ms =
    input instanceof Date
      ? input.getTime()
      : typeof input === "number"
        ? input
        : Date.parse(input);
  if (!Number.isFinite(ms)) return null;
  const shiftedMs = ms - PST_OFFSET_MS;
  const startOfDayMs = Math.floor(shiftedMs / DAY_MS) * DAY_MS;
  return new Date(startOfDayMs).toISOString().slice(0, 10);
}

function dayIndexFromDateKey(dateKey: string): number | null {
  const m = DATE_ONLY_RE.exec(dateKey);
  if (!m) return null;
  return Math.floor(
    Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) / DAY_MS,
  );
}

function computeStreakStatsFromDayIndices(
  uniqueDays: Set<number>,
  todayIdx: number | null,
): UserStreakSummary {
  if (uniqueDays.size === 0) {
    return {
      currentStreak: 0,
      longestStreak: 0,
      activeToday: false,
      activeDaysTotal: 0,
    };
  }

  const sortedAsc = Array.from(uniqueDays).sort((a, b) => a - b);
  let longest = 1;
  let run = 1;
  for (let i = 1; i < sortedAsc.length; i++) {
    if (sortedAsc[i] === sortedAsc[i - 1] + 1) {
      run += 1;
      if (run > longest) longest = run;
    } else {
      run = 1;
    }
  }

  const activeToday = todayIdx !== null && uniqueDays.has(todayIdx);

  let current = 0;
  if (todayIdx !== null) {
    let cursor = activeToday
      ? todayIdx
      : uniqueDays.has(todayIdx - 1)
        ? todayIdx - 1
        : null;
    while (cursor !== null && uniqueDays.has(cursor)) {
      current += 1;
      cursor -= 1;
    }
  }

  return {
    currentStreak: current,
    longestStreak: Math.max(longest, current),
    activeToday,
    activeDaysTotal: uniqueDays.size,
  };
}

/**
 * Compute consecutive-day streak stats from a collection of 'YYYY-MM-DD' date keys
 * (matching TopNews-API `computeStreakFromDates`).
 * Keeps a user's streak alive throughout today even before they make today's first comment
 * (counting back from yesterday if today has no activity yet).
 */
export function computeStreakFromDates(
  dates: Iterable<string>,
  now = new Date(),
  opts?: { useUtcToday?: boolean },
): UserStreakSummary {
  const uniqueDays = new Set<number>();
  for (const d of dates) {
    const idx = dayIndexFromDateKey(d);
    if (idx !== null) uniqueDays.add(idx);
  }
  const todayKey = opts?.useUtcToday
    ? toUtcDateKey(now)
    : epochDateForTimestamp(now);
  const todayIdx = todayKey ? dayIndexFromDateKey(todayKey) : null;
  return computeStreakStatsFromDayIndices(uniqueDays, todayIdx);
}

/**
 * Compute full streak summary from raw timestamps (`Date`, ISO strings, unix ms, or 'YYYY-MM-DD' UTC keys).
 */
export function computeStreakSummaryFromTimestamps(
  timestamps: Iterable<Date | string | number>,
  now = new Date(),
): UserStreakSummary {
  const keys: string[] = [];
  for (const ts of timestamps) {
    const key = toUtcDateKey(ts);
    if (key) keys.push(key);
  }
  return computeStreakFromDates(keys, now, { useUtcToday: true });
}

/**
 * Compute current consecutive-day posting/commenting streak in UTC days.
 * Keeps the streak alive throughout today if active yesterday.
 */
export function computeCurrentStreakDays(
  timestamps: Iterable<Date | string | number>,
  now = new Date(),
): number {
  return computeStreakSummaryFromTimestamps(timestamps, now).currentStreak;
}

const STREAK_CACHE_TTL_SEC = 5 * 60; // 5 minutes
const STREAK_CACHE_TTL_MS = STREAK_CACHE_TTL_SEC * 1000;
const STREAK_L1_HYDRATION_TTL_MS = Math.min(
  60_000,
  Math.floor(STREAK_CACHE_TTL_MS / 4),
);
const STREAK_CACHE_MAX_ENTRIES = 2_000;
const REDIS_BATCH_CHUNK_SIZE = 100;

type CachedStreakEntry = {
  summary: UserStreakSummary;
  expiresAt: number;
};

const streakSummaryCache = new Map<string, CachedStreakEntry>();

function streakRedisKey(userId: string): string {
  const safeId =
    userId.length <= 96
      ? userId
      : createHash("sha256").update(userId, "utf8").digest("hex").slice(0, 32);
  return `streak:v1:${safeId}`;
}

function isValidStreakSummary(raw: unknown): raw is UserStreakSummary {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const obj = raw as Record<string, unknown>;
  return (
    typeof obj.currentStreak === "number" &&
    Number.isFinite(obj.currentStreak) &&
    typeof obj.longestStreak === "number" &&
    Number.isFinite(obj.longestStreak) &&
    typeof obj.activeToday === "boolean" &&
    typeof obj.activeDaysTotal === "number" &&
    Number.isFinite(obj.activeDaysTotal)
  );
}

function getCachedStreak(userId: string): UserStreakSummary | null {
  const hit = streakSummaryCache.get(userId);
  if (!hit) return null;
  if (hit.expiresAt <= Date.now()) {
    streakSummaryCache.delete(userId);
    return null;
  }
  return hit.summary;
}

function setCachedStreak(
  userId: string,
  summary: UserStreakSummary,
  ttlMs = STREAK_CACHE_TTL_MS,
): void {
  const now = Date.now();
  if (streakSummaryCache.size >= STREAK_CACHE_MAX_ENTRIES) {
    for (const [k, v] of streakSummaryCache) {
      if (v.expiresAt <= now) streakSummaryCache.delete(k);
    }
    while (streakSummaryCache.size >= STREAK_CACHE_MAX_ENTRIES) {
      const oldest = streakSummaryCache.keys().next().value;
      if (oldest === undefined) break;
      streakSummaryCache.delete(oldest);
    }
  }
  streakSummaryCache.delete(userId);
  streakSummaryCache.set(userId, {
    summary,
    expiresAt: now + ttlMs,
  });
}

async function writeStreaksToRedis(
  entries: Array<{ userId: string; summary: UserStreakSummary }>,
): Promise<void> {
  if (entries.length === 0) return;
  const redis = getRedis();
  if (!redis) return;
  try {
    for (let start = 0; start < entries.length; start += REDIS_BATCH_CHUNK_SIZE) {
      const chunk = entries.slice(start, start + REDIS_BATCH_CHUNK_SIZE);
      const pipe = redis.pipeline();
      for (const entry of chunk) {
        pipe.set(
          streakRedisKey(entry.userId),
          JSON.stringify(entry.summary),
          "EX",
          STREAK_CACHE_TTL_SEC,
        );
      }
      await pipe.exec();
    }
  } catch {
    /* optional distributed cache */
  }
}

export function invalidateUserStreakCache(userId: string): void {
  if (!userId) return;
  streakSummaryCache.delete(userId);
  const redis = getRedis();
  if (redis) {
    void redis.del(streakRedisKey(userId)).catch(() => {});
  }
}

export function clearStreakCache(): void {
  streakSummaryCache.clear();
}

export interface StreakTargetUser {
  id: string;
  walletAddress?: string | null;
  ethWalletAddress?: string | null;
}

/**
 * Batched streak computation across web `Comment` and `ProtocolComment` timestamps
 * with a 5-min unified Redis + in-memory L1 TTL cache (zero N+1 queries).
 */
export async function computeUserStreaksBatch(
  users: StreakTargetUser[],
  opts?: { lookbackDays?: number; bypassCache?: boolean; now?: Date },
): Promise<Map<string, UserStreakSummary>> {
  const out = new Map<string, UserStreakSummary>();
  if (users.length === 0) return out;

  const lookbackDays = opts?.lookbackDays ?? 90;
  const bypassCache = opts?.bypassCache === true || lookbackDays !== 90;
  const now = opts?.now ?? new Date();

  const deduped = new Map<string, StreakTargetUser>();
  for (const u of users) {
    if (!u.id) continue;
    const prev = deduped.get(u.id);
    if (!prev) {
      deduped.set(u.id, u);
    } else {
      deduped.set(u.id, {
        id: u.id,
        walletAddress: prev.walletAddress ?? u.walletAddress ?? null,
        ethWalletAddress: prev.ethWalletAddress ?? u.ethWalletAddress ?? null,
      });
    }
  }

  const l1Missing: StreakTargetUser[] = [];
  for (const u of deduped.values()) {
    if (!bypassCache) {
      const cached = getCachedStreak(u.id);
      if (cached) {
        out.set(u.id, cached);
        continue;
      }
    }
    l1Missing.push(u);
  }
  if (l1Missing.length === 0) return out;

  let missing: StreakTargetUser[] = l1Missing;
  if (!bypassCache) {
    const redis = getRedis();
    if (redis) {
      try {
        const redisKeys = l1Missing.map((u) => streakRedisKey(u.id));
        const values: Array<string | null> = [];
        for (let start = 0; start < redisKeys.length; start += REDIS_BATCH_CHUNK_SIZE) {
          const chunk = redisKeys.slice(start, start + REDIS_BATCH_CHUNK_SIZE);
          const chunkValues = await redis.mget(...chunk);
          values.push(...chunkValues);
        }
        const stillMissing: StreakTargetUser[] = [];
        for (let i = 0; i < l1Missing.length; i += 1) {
          const u = l1Missing[i];
          const raw = values[i];
          if (raw) {
            try {
              const parsed = JSON.parse(raw) as unknown;
              if (isValidStreakSummary(parsed)) {
                setCachedStreak(u.id, parsed, STREAK_L1_HYDRATION_TTL_MS);
                out.set(u.id, parsed);
                continue;
              }
            } catch {
              /* ignore corrupt cache entry */
            }
          }
          stillMissing.push(u);
        }
        missing = stillMissing;
      } catch {
        /* fallback to Postgres on Redis errors */
      }
    }
  }
  if (missing.length === 0) return out;

  const since =
    lookbackDays > 0 ? new Date(now.getTime() - lookbackDays * DAY_MS) : undefined;
  const missingIds = missing.map((u) => u.id);

  const walletToUserId = new Map<string, string>();
  for (const u of missing) {
    const w = u.walletAddress?.trim();
    if (w) {
      walletToUserId.set(w, u.id);
      walletToUserId.set(w.toLowerCase(), u.id);
    }
    const eth = u.ethWalletAddress?.trim();
    if (eth) {
      walletToUserId.set(eth, u.id);
      walletToUserId.set(eth.toLowerCase(), u.id);
    }
  }
  const distinctWallets = Array.from(
    new Set(
      missing
        .flatMap((u) => {
          const sol = u.walletAddress?.trim();
          const eth = u.ethWalletAddress?.trim();
          return [sol, eth, eth?.toLowerCase()];
        })
        .filter((w): w is string => Boolean(w)),
    ),
  );

  if (typeof prisma.$queryRaw === "function") {
    // C-V4-13: Select distinct UTC calendar days directly in Postgres instead of
    // transferring unbounded 90d/365d raw comment rows over the wire.
    const [userDays, unlinkedWalletDays] = await Promise.all([
      prisma.$queryRaw<Array<{ userId: string; day: string }>>`
        SELECT DISTINCT
          "userId",
          TO_CHAR(DATE(("createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS "day"
        FROM "Comment"
        WHERE "userId" IN (${Prisma.join(missingIds)})
          ${since ? Prisma.sql`AND "createdAt" >= ${since}` : Prisma.empty}
        UNION
        SELECT DISTINCT
          "userId",
          TO_CHAR(DATE(("createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS "day"
        FROM "ProtocolComment"
        WHERE "hidden" = false
          AND "userId" IN (${Prisma.join(missingIds)})
          ${since ? Prisma.sql`AND "createdAt" >= ${since}` : Prisma.empty}
      `,
      distinctWallets.length > 0
        ? prisma.$queryRaw<Array<{ authorWallet: string; day: string }>>`
            SELECT DISTINCT
              "authorWallet",
              TO_CHAR(DATE(("createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS "day"
            FROM "ProtocolComment"
            WHERE "hidden" = false
              AND "userId" IS NULL
              AND "authorWallet" IN (${Prisma.join(distinctWallets)})
              ${since ? Prisma.sql`AND "createdAt" >= ${since}` : Prisma.empty}
          `
        : Promise.resolve([] as Array<{ authorWallet: string; day: string }>),
    ]);

    const daysByUserId = new Map<string, Set<string>>();
    for (const u of missing) {
      daysByUserId.set(u.id, new Set<string>());
    }
    for (const row of userDays) {
      if (row.userId && row.day) {
        daysByUserId.get(row.userId)?.add(row.day);
      }
    }
    for (const row of unlinkedWalletDays) {
      if (!row.authorWallet || !row.day) continue;
      const resolvedUserId =
        walletToUserId.get(row.authorWallet) ??
        walletToUserId.get(row.authorWallet.toLowerCase());
      if (resolvedUserId) {
        daysByUserId.get(resolvedUserId)?.add(row.day);
      }
    }

    const redisWrites: Array<{ userId: string; summary: UserStreakSummary }> = [];
    for (const u of missing) {
      const summary = computeStreakFromDates(
        daysByUserId.get(u.id) ?? [],
        now,
        { useUtcToday: true },
      );
      out.set(u.id, summary);
      if (!bypassCache) {
        setCachedStreak(u.id, summary);
        redisWrites.push({ userId: u.id, summary });
      }
    }
    if (redisWrites.length > 0) {
      await writeStreaksToRedis(redisWrites);
    }

    return out;
  }

  const [webComments, protocolComments] = await Promise.all([
    prisma.comment.findMany({
      where: {
        userId: { in: missingIds },
        ...(since ? { createdAt: { gte: since } } : {}),
      },
      select: { userId: true, createdAt: true },
    }),
    prisma.protocolComment.findMany({
      where: {
        hidden: false,
        ...(since ? { createdAt: { gte: since } } : {}),
        OR: [
          { userId: { in: missingIds } },
          ...(distinctWallets.length > 0
            ? [{ userId: null, authorWallet: { in: distinctWallets } }]
            : []),
        ],
      },
      select: { userId: true, authorWallet: true, createdAt: true },
    }),
  ]);

  const timestampsByUserId = new Map<string, Date[]>();
  for (const u of missing) {
    timestampsByUserId.set(u.id, []);
  }

  for (const row of webComments) {
    timestampsByUserId.get(row.userId)?.push(row.createdAt);
  }

  for (const row of protocolComments) {
    const resolvedUserId =
      row.userId ??
      walletToUserId.get(row.authorWallet) ??
      walletToUserId.get(row.authorWallet.toLowerCase());
    if (resolvedUserId) {
      timestampsByUserId.get(resolvedUserId)?.push(row.createdAt);
    }
  }

  const fallbackRedisWrites: Array<{ userId: string; summary: UserStreakSummary }> = [];
  for (const u of missing) {
    const summary = computeStreakSummaryFromTimestamps(
      timestampsByUserId.get(u.id) ?? [],
      now,
    );
    out.set(u.id, summary);
    if (!bypassCache) {
      setCachedStreak(u.id, summary);
      fallbackRedisWrites.push({ userId: u.id, summary });
    }
  }
  if (fallbackRedisWrites.length > 0) {
    await writeStreaksToRedis(fallbackRedisWrites);
  }

  return out;
}

/**
 * Batched helper returning current streak days per `userId`.
 */
export async function computeUserStreakDaysBatch(
  users: StreakTargetUser[],
  opts?: { lookbackDays?: number; bypassCache?: boolean; now?: Date },
): Promise<Map<string, number>> {
  const summaries = await computeUserStreaksBatch(users, opts);
  const out = new Map<string, number>();
  for (const [id, s] of summaries) {
    out.set(id, s.currentStreak);
  }
  return out;
}

/**
 * Compute full streak summary for a single user across `Comment` and `ProtocolComment`.
 */
export async function computeUserStreakSummary(
  userId: string,
  walletAddress?: string | null,
  opts?: { lookbackDays?: number; bypassCache?: boolean; now?: Date },
): Promise<UserStreakSummary> {
  const map = await computeUserStreaksBatch(
    [{ id: userId, walletAddress: walletAddress ?? null }],
    opts,
  );
  return (
    map.get(userId) ?? {
      currentStreak: 0,
      longestStreak: 0,
      activeToday: false,
      activeDaysTotal: 0,
    }
  );
}

/**
 * Compute current consecutive-day streak count for a single user across `Comment` and `ProtocolComment`.
 */
export async function computeUserStreakDays(
  userId: string,
  walletAddress?: string | null,
  opts?: { lookbackDays?: number; bypassCache?: boolean; now?: Date },
): Promise<number> {
  const summary = await computeUserStreakSummary(userId, walletAddress, opts);
  return summary.currentStreak;
}
