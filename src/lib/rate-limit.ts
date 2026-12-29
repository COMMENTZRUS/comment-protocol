import { createHash, randomUUID } from "node:crypto";
import { isIP } from "node:net";
import { NextRequest, NextResponse } from "next/server";
import { getRedis, isRedisEnvConfiguredButInvalid } from "@/lib/redis";

const MAX_MEMORY_ENTRIES = 5_000;
const MAX_KEY_LENGTH = 128;
let warnedMissingDistributedStore = false;

type MemoryBucket = {
  timestamps: number[];
  expiresAt: number;
};

export type RateLimitOptions = {
  /**
   * When true in production, fail closed (allowed: false) if the configured distributed
   * Redis/Upstash backend errors or is unavailable (or if RATE_LIMIT_REQUIRE_DISTRIBUTED=true).
   */
  failClosed?: boolean;
};

export type RateLimitResult = {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
};

const memoryStore = new Map<string, MemoryBucket>();

const SLIDING_WINDOW_LUA = `
local key = KEYS[1]
local now = tonumber(ARGV[1])
local window_ms = tonumber(ARGV[2])
local limit = tonumber(ARGV[3])
local member = ARGV[4]
local window_start = now - window_ms

redis.call('ZREMRANGEBYSCORE', key, '-inf', window_start)
local count = redis.call('ZCARD', key)

if count >= limit then
  local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
  local retry_ms = window_ms
  if oldest and #oldest >= 2 then
    retry_ms = tonumber(oldest[2]) + window_ms - now
    if retry_ms < 1000 then
      retry_ms = 1000
    end
  end
  return {0, 0, math.ceil(retry_ms / 1000)}
end

redis.call('ZADD', key, now, member)
redis.call('PEXPIRE', key, window_ms)
local remaining = limit - count - 1
if remaining < 0 then
  remaining = 0
end
return {1, remaining, 0}
`;

function parseTrustedProxyHops(): number {
  const raw = process.env.TRUSTED_PROXY_HOPS?.trim();
  if (!raw) return 1;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 1) return 1;
  return Math.min(parsed, 10);
}

function normalizeValidIp(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let candidate = raw.trim();
  if (!candidate || candidate.length > 64) return null;
  // Strip optional brackets around IPv6 literal (e.g. "[::1]")
  if (candidate.startsWith("[") && candidate.endsWith("]")) {
    candidate = candidate.slice(1, -1);
  }
  return isIP(candidate) !== 0 ? candidate : null;
}

function extractRightmostTrustedHop(headerValue: string | null, trustedHops: number): string | null {
  if (!headerValue) return null;
  const parts = headerValue
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length === 0) return null;
  const targetIdx = Math.max(0, parts.length - trustedHops);
  return normalizeValidIp(parts[targetIdx]);
}

export function getClientIp(req: NextRequest | Request): string {
  const trustedHops = parseTrustedProxyHops();

  // 1. Platform-injected headers (overwritten by Vercel / Cloudflare edge proxies).
  const vercelIp = extractRightmostTrustedHop(
    req.headers.get("x-vercel-forwarded-for"),
    trustedHops,
  );
  if (vercelIp) return vercelIp;

  const cfIp = normalizeValidIp(req.headers.get("cf-connecting-ip"));
  if (cfIp) return cfIp;

  const realIp = normalizeValidIp(req.headers.get("x-real-ip"));
  if (realIp) return realIp;

  // 2. Standard x-forwarded-for: trust rightmost proxy-appended hop (never spoofable leftmost).
  const xffIp = extractRightmostTrustedHop(
    req.headers.get("x-forwarded-for"),
    trustedHops,
  );
  if (xffIp) return xffIp;

  return "unknown";
}

function normalizeRateLimitKey(rawKey: string): string {
  const trimmed = rawKey.trim();
  if (trimmed.length <= MAX_KEY_LENGTH) return trimmed;
  const digest = createHash("sha256").update(trimmed, "utf8").digest("hex").slice(0, 32);
  return `${trimmed.slice(0, MAX_KEY_LENGTH - 33)}:${digest}`;
}

function pruneMemoryStore(now: number): void {
  for (const [k, bucket] of memoryStore) {
    if (bucket.expiresAt <= now) {
      memoryStore.delete(k);
    }
  }
  while (memoryStore.size >= MAX_MEMORY_ENTRIES) {
    const oldestKey = memoryStore.keys().next().value;
    if (oldestKey === undefined) break;
    memoryStore.delete(oldestKey);
  }
}

function checkMemoryRateLimit(
  key: string,
  limit: number,
  windowSeconds: number,
): RateLimitResult {
  const now = Date.now();
  const windowMs = windowSeconds * 1000;
  const windowStart = now - windowMs;

  const existing = memoryStore.get(key);
  const timestamps = existing
    ? existing.timestamps.filter((ts) => ts > windowStart)
    : [];

  if (timestamps.length >= limit) {
    const oldest = timestamps[0] ?? now;
    const retryAfterSeconds = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
    memoryStore.set(key, { timestamps, expiresAt: now + windowMs });
    return { allowed: false, remaining: 0, retryAfterSeconds };
  }

  if (!existing && memoryStore.size >= MAX_MEMORY_ENTRIES) {
    pruneMemoryStore(now);
  }

  timestamps.push(now);
  memoryStore.delete(key);
  memoryStore.set(key, { timestamps, expiresAt: now + windowMs });

  return {
    allowed: true,
    remaining: Math.max(0, limit - timestamps.length),
    retryAfterSeconds: 0,
  };
}

export async function checkRateLimit(
  key: string,
  limit: number,
  windowSeconds: number,
  options?: RateLimitOptions,
): Promise<RateLimitResult> {
  const safeKey = normalizeRateLimitKey(key);
  const safeWindow = Math.max(1, Math.trunc(windowSeconds));
  const safeLimit = Math.trunc(limit);
  if (safeLimit <= 0) {
    return { allowed: false, remaining: 0, retryAfterSeconds: safeWindow };
  }

  const now = Date.now();
  const windowMs = safeWindow * 1000;
  const member = `${now}:${randomUUID()}`;
  const redisKey = `rl:${safeKey}`;

  let distributedConfigured = false;
  let distributedFailed = false;

  const redis = getRedis();
  if (redis) {
    distributedConfigured = true;
    try {
      const result = (await redis.eval(
        SLIDING_WINDOW_LUA,
        1,
        redisKey,
        String(now),
        String(windowMs),
        String(safeLimit),
        member,
      )) as [number, number, number];

      if (Array.isArray(result) && result.length >= 3) {
        return {
          allowed: Number(result[0]) === 1,
          remaining: Math.max(0, Number(result[1]) || 0),
          retryAfterSeconds: Math.max(0, Number(result[2]) || 0),
        };
      }
      distributedFailed = true;
    } catch {
      distributedFailed = true;
    }
  }

  const isProd = process.env.NODE_ENV === "production";
  if (options?.failClosed && isProd) {
    if (distributedFailed) {
      return {
        allowed: false,
        remaining: 0,
        retryAfterSeconds: Math.min(safeWindow, 30),
      };
    }
    if (!distributedConfigured) {
      // M-2: Fail closed in production when Upstash/Redis env vars are explicitly set but invalid,
      // or when RATE_LIMIT_REQUIRE_DISTRIBUTED=true.
      if (
        isRedisEnvConfiguredButInvalid() ||
        process.env.RATE_LIMIT_REQUIRE_DISTRIBUTED === "true"
      ) {
        return {
          allowed: false,
          remaining: 0,
          retryAfterSeconds: Math.min(safeWindow, 30),
        };
      }
      if (!warnedMissingDistributedStore) {
        warnedMissingDistributedStore = true;
        console.warn(
          "[rate-limit] failClosed requested in production without REDIS_URL or UPSTASH_REDIS_REST_URL; falling back to per-isolate memory store.",
        );
      }
    }
  }

  return checkMemoryRateLimit(safeKey, safeLimit, safeWindow);
}

export function rateLimitResponse(
  retryAfterSeconds: number,
  headers?: HeadersInit,
): NextResponse {
  const retryAfter = Math.max(1, Math.ceil(retryAfterSeconds));
  const resHeaders = new Headers(headers);
  resHeaders.set("Retry-After", String(retryAfter));
  return NextResponse.json(
    { error: "Too many requests" },
    { status: 429, headers: resHeaders },
  );
}
