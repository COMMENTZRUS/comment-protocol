import { createHash } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";
import { getRedis } from "@/lib/redis";
import { v1CorsHeaders, v1CorsPreflight, withV1Cors } from "@/lib/protocol/cors";
import {
  PayloadTooLargeError,
  readRequestTextWithLimit,
} from "@/lib/protocol/request-body";
import { redactRpcError } from "@/lib/protocol/rpc";
import {
  isRisc0ProverConfigured,
  verifyDailyTallyProofViaRailway,
  type Risc0VerifyResult,
} from "@/lib/protocol/risc0-prover";

export const dynamic = "force-dynamic";

const MAX_VERIFY_BODY_BYTES = 2 * 1024 * 1024; // 2 MiB hard streaming cap (H-V4-28)
const MAX_SEAL_CHARS = 2_000_000;
const MIN_SEAL_CHARS = 64;
const VERIFY_CACHE_TTL_MS = 10 * 60_000;
const VERIFY_L1_HYDRATION_TTL_MS = Math.min(60_000, Math.floor(VERIFY_CACHE_TTL_MS / 4));
const VERIFY_CACHE_MAX_ENTRIES = 256;
const HEX_EVEN_RE = /^(?:0x)?[0-9a-fA-F]+$/;
const HEX_32_RE = /^(?:0x)?[0-9a-fA-F]{64}$/;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * H-4: Explicit allowlist of deterministic negative verification verdicts safe to cache.
 * Any unlisted failure (network errors like `fetch failed`/`ECONNRESET`/`ETIMEDOUT`,
 * HTTP 429/5xx, timeouts, DNS/config blocks) is treated as transient and NOT cached.
 */
const DETERMINISTIC_NEGATIVE_REASONS = new Set([
  "rejected",
  "invalid_seal",
  "invalid_receipt",
  "invalid_journal",
  "invalid_proof",
  "verification_failed",
  "risc0_image_id_invalid",
  "risc0_image_id_mismatch",
  "journal_mismatch",
  "journal_hash_mismatch",
  "claim_digest_mismatch",
  "seal_decode_error",
  "prover_verify_http_400",
  "prover_verify_http_422",
]);

function isCacheableVerifyOutcome(result: Risc0VerifyResult): boolean {
  if (result.verified) return true;
  return (
    typeof result.reason === "string" &&
    DETERMINISTIC_NEGATIVE_REASONS.has(result.reason.trim().toLowerCase())
  );
}

const memoryVerifyCache = new Map<
  string,
  { result: Risc0VerifyResult; expiresAt: number }
>();

function setMemoryVerifyCache(
  cacheKey: string,
  result: Risc0VerifyResult,
  ttlMs = VERIFY_CACHE_TTL_MS,
): void {
  const now = Date.now();
  if (memoryVerifyCache.size >= VERIFY_CACHE_MAX_ENTRIES) {
    for (const [k, entry] of memoryVerifyCache) {
      if (entry.expiresAt <= now) memoryVerifyCache.delete(k);
    }
    while (memoryVerifyCache.size >= VERIFY_CACHE_MAX_ENTRIES) {
      const oldest = memoryVerifyCache.keys().next().value;
      if (oldest === undefined) break;
      memoryVerifyCache.delete(oldest);
    }
  }
  memoryVerifyCache.delete(cacheKey);
  memoryVerifyCache.set(cacheKey, {
    result,
    expiresAt: now + ttlMs,
  });
}

function isValidSealFormat(seal: string): boolean {
  if (seal.length < MIN_SEAL_CHARS || seal.length > MAX_SEAL_CHARS) {
    return false;
  }
  const cleanHex = seal.startsWith("0x") || seal.startsWith("0X") ? seal.slice(2) : seal;
  if (cleanHex.length > 0 && cleanHex.length % 2 === 0 && /^[0-9a-fA-F]+$/.test(cleanHex)) {
    return true;
  }
  if (seal.length % 4 === 0 && BASE64_RE.test(seal)) {
    return true;
  }
  return false;
}

async function getCachedVerifyResult(cacheKey: string): Promise<Risc0VerifyResult | null> {
  const now = Date.now();
  const mem = memoryVerifyCache.get(cacheKey);
  if (mem) {
    if (mem.expiresAt > now) return mem.result;
    memoryVerifyCache.delete(cacheKey);
  }
  const redis = getRedis();
  if (redis) {
    try {
      const raw = await redis.get(`risc0:verify:${cacheKey}`);
      if (raw) {
        const parsed = JSON.parse(raw) as Risc0VerifyResult;
        // H-5 / M-2: Enforce VERIFY_CACHE_MAX_ENTRIES on Redis-hit hydration and cap L1 TTL.
        setMemoryVerifyCache(cacheKey, parsed, VERIFY_L1_HYDRATION_TTL_MS);
        return parsed;
      }
    } catch {
      // ignore redis read errors
    }
  }
  return null;
}

async function setCachedVerifyResult(
  cacheKey: string,
  result: Risc0VerifyResult,
): Promise<void> {
  setMemoryVerifyCache(cacheKey, result, VERIFY_CACHE_TTL_MS);

  const redis = getRedis();
  if (redis) {
    try {
      await redis.set(
        `risc0:verify:${cacheKey}`,
        JSON.stringify(result),
        "EX",
        Math.floor(VERIFY_CACHE_TTL_MS / 1000),
      );
    } catch {
      // ignore redis write errors
    }
  }
}

export async function OPTIONS(req: NextRequest) {
  return v1CorsPreflight(req);
}

/**
 * POST /api/v1/pools/verify-proof
 * Cryptographically verifies a RISC Zero tally proof receipt (`seal`, optional `journalHex` / `imageId`)
 * via the self-hosted Railway `comment-protocol-risc0-prover` service.
 */
export async function POST(req: NextRequest) {
  const origin = req.headers.get("origin");
  // H-V4-28: Tighter rate limit (5/min, failClosed in prod) to prevent prover starvation
  const rl = await checkRateLimit(`v1:pools:verify-proof:${getClientIp(req)}`, 5, 60, {
    failClosed: true,
  });
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds, v1CorsHeaders(origin));
  }

  if (!isRisc0ProverConfigured()) {
    return withV1Cors(
      NextResponse.json(
        {
          verified: false,
          reason: "risc0_prover_not_configured",
          message:
            "Set RISC0_PROVER_URL (e.g. your self-hosted Railway comment-protocol-risc0-prover service) to enable live RISC Zero receipt verification.",
        },
        { status: 503 },
      ),
      origin,
    );
  }

  let body: {
    seal?: unknown;
    journalHex?: unknown;
    imageId?: unknown;
  };
  try {
    // H-V4-28: Enforce strict 2 MiB streaming byte cap before JSON parsing
    const rawText = await readRequestTextWithLimit(req, MAX_VERIFY_BODY_BYTES);
    const parsed = JSON.parse(rawText) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return withV1Cors(
        NextResponse.json({ error: "Invalid JSON body." }, { status: 400 }),
        origin,
      );
    }
    body = parsed as typeof body;
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      return withV1Cors(
        NextResponse.json(
          { verified: false, reason: "payload_too_large", error: err.message },
          { status: 413 },
        ),
        origin,
      );
    }
    return withV1Cors(NextResponse.json({ error: "Invalid JSON body." }, { status: 400 }), origin);
  }

  const seal = typeof body.seal === "string" ? body.seal.trim() : "";
  const journalHex =
    typeof body.journalHex === "string" && body.journalHex.trim()
      ? body.journalHex.trim()
      : undefined;
  const imageId =
    typeof body.imageId === "string" && body.imageId.trim() ? body.imageId.trim() : undefined;

  if (!isValidSealFormat(seal)) {
    return withV1Cors(
      NextResponse.json(
        { verified: false, reason: "invalid_or_oversized_seal" },
        { status: 400 },
      ),
      origin,
    );
  }
  if (
    journalHex &&
    (journalHex.length > 256_000 ||
      !HEX_EVEN_RE.test(journalHex) ||
      journalHex.replace(/^0x/i, "").length % 2 !== 0)
  ) {
    return withV1Cors(
      NextResponse.json({ verified: false, reason: "invalid_journal_hex" }, { status: 400 }),
      origin,
    );
  }
  if (imageId && !HEX_32_RE.test(imageId)) {
    return withV1Cors(
      NextResponse.json({ verified: false, reason: "invalid_image_id" }, { status: 400 }),
      origin,
    );
  }

  // H-V4-28: Cache verification outcomes by sha256(seal) (+ optional journalHex/imageId)
  const cacheKey = createHash("sha256")
    .update(seal)
    .update("\0")
    .update(journalHex ?? "")
    .update("\0")
    .update((imageId ?? "").toLowerCase())
    .digest("hex");

  const cached = await getCachedVerifyResult(cacheKey);
  if (cached) {
    return withV1Cors(
      NextResponse.json(
        { ...cached, cached: true },
        { status: cached.verified ? 200 : 422 },
      ),
      origin,
    );
  }

  const rawResult = await verifyDailyTallyProofViaRailway({ seal, journalHex, imageId });
  const result: Risc0VerifyResult = {
    ...rawResult,
    reason: rawResult.reason ? redactRpcError(rawResult.reason) : rawResult.reason,
  };

  // H-4: Allowlist strictly deterministic crypto outcomes (verified=true or known invalid-proof verdicts)
  // so transient network/429/5xx errors never poison the 10-minute cache.
  if (isCacheableVerifyOutcome(result)) {
    await setCachedVerifyResult(cacheKey, result);
  }

  return withV1Cors(NextResponse.json(result, { status: result.verified ? 200 : 422 }), origin);
}
