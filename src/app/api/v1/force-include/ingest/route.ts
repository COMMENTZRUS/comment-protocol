import { NextRequest, NextResponse } from "next/server";
import { v1CorsHeaders, v1CorsPreflight, withV1Cors } from "@/lib/protocol/cors";
import { ingestForceIncludeTxSignature } from "@/lib/protocol/force-include";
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
export async function POST(req: NextRequest) {
  const origin = req.headers.get("origin");
  const rl = await checkRateLimit(`v1:force-include:ingest:${getClientIp(req)}`, 30, 60);
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds, v1CorsHeaders(origin));
  }

  let body: { txSignature?: string };
  try {
    body = (await req.json()) as { txSignature?: string };
  } catch {
    return withV1Cors(NextResponse.json({ error: "Invalid JSON" }, { status: 400 }), origin);
  }

  if (typeof body.txSignature !== "string" || !body.txSignature.trim()) {
    return withV1Cors(
      NextResponse.json({ error: "txSignature is required" }, { status: 400 }),
      origin,
    );
  }

  try {
    const result = await ingestForceIncludeTxSignature(body.txSignature);
    return withV1Cors(NextResponse.json({ ok: true, ...result }), origin);
  } catch (err) {
    return withV1Cors(
      NextResponse.json(
        { error: err instanceof Error ? err.message : "Failed to ingest force-include tx" },
        { status: 400 },
      ),
      origin,
    );
  }
}
