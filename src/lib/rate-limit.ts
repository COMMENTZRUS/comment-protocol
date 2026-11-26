import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
import { NextRequest, NextResponse } from "next/server";
import { getRedis } from "@/lib/redis";

const MAX_MEMORY_ENTRIES = 5_000;
const MAX_IP_LENGTH = 45;

type MemoryBucket = {
  timestamps: number[];
  expiresAt: number;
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

function normalizeAndValidateIp(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let candidate = raw.trim();
  if (!candidate) return null;

  // Strip optional brackets around IPv6 (e.g. "[::1]" or "[::1]:12345")
  if (candidate.startsWith("[")) {
    const endBracket = candidate.indexOf("]");
    if (endBracket === -1) return null;
    candidate = candidate.slice(1, endBracket).trim();
  } else if (/^\d{1,3}(?:\.\d{1,3}){3}:\d{1,5}$/.test(candidate)) {
    // Strip optional :port suffix from IPv4
    candidate = candidate.slice(0, candidate.lastIndexOf(":"));
  }

  if (!candidate || candidate.length > MAX_IP_LENGTH) return null;
  if (isIP(candidate) === 0) return null;
  return candidate.toLowerCase();
}

function extractRightmostValidIp(headerValue: string | null): string | null {
  if (!headerValue) return null;
  const parts = headerValue.split(",");
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    const valid = normalizeAndValidateIp(parts[i]);
    if (valid) return valid;
  }
  return null;
}

export function getClientIp(req: NextRequest): string {
  // 1. Prefer Vercel's platform-set header (not spoofable by clients on Vercel edge)
  const vercelIp = extractRightmostValidIp(req.headers.get("x-vercel-forwarded-for"));
  if (vercelIp) return vercelIp;

  // 2. Cloudflare connecting IP
  const cfIp = normalizeAndValidateIp(req.headers.get("cf-connecting-ip"));
  if (cfIp) return cfIp;

  // 3. Proxy-overwritten x-real-ip
  const realIp = normalizeAndValidateIp(req.headers.get("x-real-ip"));
  if (realIp) return realIp;

  // 4. Fallback to rightmost valid IP in x-forwarded-for (avoiding leftmost client-spoofed entries)
  const forwardedIp = extractRightmostValidIp(req.headers.get("x-forwarded-for"));
  if (forwardedIp) return forwardedIp;

  return "unknown";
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
): { allowed: boolean; remaining: number; retryAfterSeconds: number } {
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
): Promise<{ allowed: boolean; remaining: number; retryAfterSeconds: number }> {
  const safeWindow = Math.max(1, Math.trunc(windowSeconds));
  const safeLimit = Math.trunc(limit);
  if (safeLimit <= 0) {
    return { allowed: false, remaining: 0, retryAfterSeconds: safeWindow };
  }

  const redis = getRedis();
  if (redis) {
    try {
      const now = Date.now();
      const windowMs = safeWindow * 1000;
      const member = `${now}:${randomUUID()}`;
      const result = (await redis.eval(
        SLIDING_WINDOW_LUA,
        1,
        `rl:${key}`,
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
    } catch {
      /* fall through to bounded in-memory fallback */
    }
  }

  return checkMemoryRateLimit(key, safeLimit, safeWindow);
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
