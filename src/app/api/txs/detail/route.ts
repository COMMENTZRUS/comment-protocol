import { NextRequest, NextResponse } from "next/server";
import { applyEdgeCacheHeaders } from "@/lib/api-helpers";
import { explorerTxUrl, parseSupportedChainId, txChainVm } from "@/lib/evm-chains";
import { isValidTxId, normalizeTxId } from "@/lib/chain-tx";
import { redactRpcError } from "@/lib/protocol/rpc";
import { getRedis } from "@/lib/redis";
import { fetchTxDetail, type FetchedTxDetail } from "@/lib/tx-fetch";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";

const CONFIRMED_TTL_SEC = 86_400; // 24 hours
const PENDING_TTL_SEC = 60;
const NOT_FOUND_TTL_SEC = 120;
const MAX_MEM_ENTRIES = 1_000;

type CachedTxDetail =
  | { found: true; detail: FetchedTxDetail; expiresAt: number }
  | { found: false; expiresAt: number };

const txDetailMemCache = new Map<string, CachedTxDetail>();

function isConfirmedTx(detail: FetchedTxDetail): boolean {
  return (
    detail.blockNumber !== null &&
    (detail.status === "success" || detail.status === "failed")
  );
}

function setMemCache(key: string, entry: CachedTxDetail): void {
  const now = Date.now();
  if (txDetailMemCache.size >= MAX_MEM_ENTRIES) {
    for (const [k, v] of txDetailMemCache) {
      if (v.expiresAt <= now) txDetailMemCache.delete(k);
    }
    while (txDetailMemCache.size >= MAX_MEM_ENTRIES) {
      const oldest = txDetailMemCache.keys().next().value;
      if (oldest === undefined) break;
      txDetailMemCache.delete(oldest);
    }
  }
  txDetailMemCache.delete(key);
  txDetailMemCache.set(key, entry);
}

async function getCachedTxDetail(
  cacheKey: string
): Promise<{ hit: false } | { hit: true; detail: FetchedTxDetail | null }> {
  const now = Date.now();
  const mem = txDetailMemCache.get(cacheKey);
  if (mem) {
    if (mem.expiresAt > now) {
      return { hit: true, detail: mem.found ? mem.detail : null };
    }
    txDetailMemCache.delete(cacheKey);
  }

  const redis = getRedis();
  if (!redis) return { hit: false };
  try {
    const raw = await redis.get(cacheKey);
    if (!raw) return { hit: false };
    const parsed = JSON.parse(raw) as
      | { found: true; detail: FetchedTxDetail }
      | { found: false };
    if (parsed && parsed.found === false) {
      const l1HydrationTtlMs = Math.min(60_000, Math.floor((NOT_FOUND_TTL_SEC * 1000) / 4));
      setMemCache(cacheKey, {
        found: false,
        expiresAt: now + l1HydrationTtlMs,
      });
      return { hit: true, detail: null };
    }
    if (parsed && parsed.found === true && parsed.detail) {
      const ttlSec = isConfirmedTx(parsed.detail)
        ? CONFIRMED_TTL_SEC
        : PENDING_TTL_SEC;
      const l1HydrationTtlMs = Math.min(60_000, Math.floor((ttlSec * 1000) / 4));
      setMemCache(cacheKey, {
        found: true,
        detail: parsed.detail,
        expiresAt: now + l1HydrationTtlMs,
      });
      return { hit: true, detail: parsed.detail };
    }
  } catch {
    /* ignore cache error */
  }
  return { hit: false };
}

async function setCachedTxDetail(
  cacheKey: string,
  detail: FetchedTxDetail | null
): Promise<void> {
  const now = Date.now();
  const ttlSec =
    detail === null
      ? NOT_FOUND_TTL_SEC
      : isConfirmedTx(detail)
        ? CONFIRMED_TTL_SEC
        : PENDING_TTL_SEC;

  setMemCache(
    cacheKey,
    detail === null
      ? { found: false, expiresAt: now + ttlSec * 1000 }
      : { found: true, detail, expiresAt: now + ttlSec * 1000 }
  );

  const redis = getRedis();
  if (!redis) return;
  try {
    const payload =
      detail === null ? { found: false } : { found: true, detail };
    await redis.set(cacheKey, JSON.stringify(payload), "EX", ttlSec);
  } catch {
    /* optional cache */
  }
}

export async function GET(req: NextRequest) {
  const rl = await checkRateLimit(`txs:detail:${getClientIp(req)}`, 30, 60);
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds);
  }

  const chainRaw = req.nextUrl.searchParams.get("chainId");
  const hashRaw = (req.nextUrl.searchParams.get("hash") ?? "").trim();
  if ((chainRaw && chainRaw.length > 20) || hashRaw.length > 200) {
    return NextResponse.json({ error: "Query parameter too long" }, { status: 400 });
  }
  const chainId = parseSupportedChainId(chainRaw);
  if (chainId === null) {
    return NextResponse.json({ error: "Invalid or unsupported chainId" }, { status: 400 });
  }
  if (!isValidTxId(chainId, hashRaw)) {
    return NextResponse.json(
      {
        error:
          txChainVm(chainId) === "solana"
            ? "Invalid Solana signature (base58, ~88 characters)"
            : "Invalid EVM transaction hash (0x + 64 hex)",
      },
      { status: 400 }
    );
  }
  const hash = normalizeTxId(chainId, hashRaw);
  const cacheKey = `txdetail:v1:${chainId}:${hash}`;

  try {
    const cached = await getCachedTxDetail(cacheKey);
    const detail = cached.hit ? cached.detail : await fetchTxDetail(chainId, hash);
    if (!cached.hit) {
      await setCachedTxDetail(cacheKey, detail);
    }

    if (!detail) {
      return applyEdgeCacheHeaders(
        NextResponse.json({ error: "Transaction not found" }, { status: 404 }),
        req,
        "public, s-maxage=60, stale-while-revalidate=300"
      );
    }

    const cacheControl = isConfirmedTx(detail)
      ? "public, s-maxage=86400, stale-while-revalidate=604800"
      : "public, s-maxage=300, stale-while-revalidate=3600";

    return applyEdgeCacheHeaders(
      NextResponse.json({
        ...detail,
        explorerUrl: explorerTxUrl(chainId, hash),
        vm: txChainVm(chainId),
      }),
      req,
      cacheControl
    );
  } catch (err) {
    console.warn("[api/txs/detail] RPC fetch failed:", redactRpcError(err));
    return NextResponse.json(
      { error: "Blockchain RPC temporarily unavailable" },
      { status: 502 }
    );
  }
}
