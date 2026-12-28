import { NextRequest, NextResponse } from "next/server";
import { v1CorsHeaders, v1CorsPreflight, withV1Cors } from "@/lib/protocol/cors";
import {
  ingestForceIncludeTxSignature,
  isValidSolanaSignature,
} from "@/lib/protocol/force-include";
import {
  PayloadTooLargeError,
  readRequestTextWithLimit,
} from "@/lib/protocol/request-body";
import { redactRpcError } from "@/lib/protocol/rpc";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";

export async function OPTIONS(req: NextRequest) {
  return v1CorsPreflight(req);
}

/**
 * POST /api/v1/force-include/ingest
 * Permissionlessly verifies a confirmed Solana Force-Include SPL Memo v2 transaction
 * and ingests its signed comment(s) or vote(s) directly from L1.
 */
const MAX_INGEST_BODY_BYTES = 4096;

export async function POST(req: NextRequest) {
  const origin = req.headers.get("origin");
  const rl = await checkRateLimit(`v1:force-include:ingest:${getClientIp(req)}`, 30, 60);
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds, v1CorsHeaders(origin));
  }

  let rawText: string;
  try {
    rawText = await readRequestTextWithLimit(req, MAX_INGEST_BODY_BYTES);
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      return withV1Cors(
        NextResponse.json({ error: "Request body too large" }, { status: 413 }),
        origin,
      );
    }
    return withV1Cors(NextResponse.json({ error: "Invalid JSON" }, { status: 400 }), origin);
  }

  let body: { txSignature?: unknown };
  try {
    const parsed = JSON.parse(rawText) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return withV1Cors(NextResponse.json({ error: "Invalid JSON" }, { status: 400 }), origin);
    }
    body = parsed as { txSignature?: unknown };
  } catch {
    return withV1Cors(NextResponse.json({ error: "Invalid JSON" }, { status: 400 }), origin);
  }

  if (
    typeof body.txSignature !== "string" ||
    !body.txSignature.trim() ||
    !isValidSolanaSignature(body.txSignature)
  ) {
    return withV1Cors(
      NextResponse.json({ error: "Valid Solana txSignature is required" }, { status: 400 }),
      origin,
    );
  }

  try {
    const result = await ingestForceIncludeTxSignature(body.txSignature);
    return withV1Cors(NextResponse.json({ ok: true, ...result }), origin);
  } catch (err) {
    return withV1Cors(
      NextResponse.json(
        { error: redactRpcError(err) || "Failed to ingest force-include tx" },
        { status: 400 },
      ),
      origin,
    );
  }
}
