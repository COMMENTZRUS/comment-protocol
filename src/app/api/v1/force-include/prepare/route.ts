import { NextRequest, NextResponse } from "next/server";
import { v1CorsHeaders, v1CorsPreflight, withV1Cors } from "@/lib/protocol/cors";
import { prepareForceIncludePayload } from "@/lib/protocol/force-include";
import type { CanonicalCommentV1 } from "@/lib/protocol/constants";
import type { CanonicalVoteV1 } from "@/lib/protocol/canonical-action";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";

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

  let body: {
    kind?: "comment" | "vote";
    appId?: string;
    comment?: CanonicalCommentV1;
    vote?: CanonicalVoteV1;
    feePayer?: string | null;
  };
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return withV1Cors(NextResponse.json({ error: "Invalid JSON" }, { status: 400 }), origin);
  }

  if (body.kind !== "comment" && body.kind !== "vote") {
    return withV1Cors(
      NextResponse.json({ error: "kind must be 'comment' or 'vote'" }, { status: 400 }),
      origin,
    );
  }

  try {
    const prepared = await prepareForceIncludePayload({
      kind: body.kind,
      appId: body.appId,
      comment: body.comment,
      vote: body.vote,
      feePayer: body.feePayer,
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
