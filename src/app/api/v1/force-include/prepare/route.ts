import { NextRequest, NextResponse } from "next/server";
import { MAX_COMMENT_JSON_BYTES } from "@/lib/protocol/constants";
import { v1CorsHeaders, v1CorsPreflight, withV1Cors } from "@/lib/protocol/cors";
import { prepareForceIncludePayload } from "@/lib/protocol/force-include";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";

const MAX_PREPARE_BODY_BYTES = MAX_COMMENT_JSON_BYTES + 4096;

export async function OPTIONS(req: NextRequest) {
  return v1CorsPreflight(req);
}

/**
 * POST /api/v1/force-include/prepare
 * Prepares a compact Solana SPL Memo v2 Force-Include payload (and optional unsigned tx)
 * for an already-signed comment or vote so users can bypass any censoring sequencer.
 */
export async function POST(req: NextRequest) {
  const origin = req.headers.get("origin");
  const rl = await checkRateLimit(`v1:force-include:prepare:${getClientIp(req)}`, 30, 60);
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds, v1CorsHeaders(origin));
  }

  const contentLength = Number(req.headers.get("content-length") || "0");
  if (Number.isFinite(contentLength) && contentLength > MAX_PREPARE_BODY_BYTES) {
    return withV1Cors(
      NextResponse.json({ error: "Request body too large" }, { status: 413 }),
      origin,
    );
  }

  let body: {
    kind?: "comment" | "vote";
    appId?: unknown;
    comment?: unknown;
    vote?: unknown;
    feePayer?: unknown;
  };
  try {
    const rawText = await req.text();
    if (Buffer.byteLength(rawText, "utf8") > MAX_PREPARE_BODY_BYTES) {
      return withV1Cors(
        NextResponse.json({ error: "Request body too large" }, { status: 413 }),
        origin,
      );
    }
    const parsed = JSON.parse(rawText) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return withV1Cors(NextResponse.json({ error: "Invalid JSON" }, { status: 400 }), origin);
    }
    body = parsed as typeof body;
  } catch {
    return withV1Cors(NextResponse.json({ error: "Invalid JSON" }, { status: 400 }), origin);
  }

  if (body.kind !== "comment" && body.kind !== "vote") {
    return withV1Cors(
      NextResponse.json({ error: "kind must be 'comment' or 'vote'" }, { status: 400 }),
      origin,
    );
  }

  const appId = typeof body.appId === "string" ? body.appId : undefined;
  const feePayer = typeof body.feePayer === "string" ? body.feePayer : null;

  try {
    const prepared = await prepareForceIncludePayload({
      kind: body.kind,
      appId,
      comment: body.comment,
      vote: body.vote,
      feePayer,
    });
    return withV1Cors(NextResponse.json(prepared), origin);
  } catch (err) {
    return withV1Cors(
      NextResponse.json(
        { error: err instanceof Error ? err.message : "Failed to prepare force-include" },
        { status: 400 },
      ),
      origin,
    );
  }
}
