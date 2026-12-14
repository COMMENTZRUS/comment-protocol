import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getAuthedDbUser } from "@/lib/auth-user";
import { v1CorsHeaders, v1CorsPreflight, withV1Cors } from "@/lib/protocol/cors";
import { voteProtocolComment } from "@/lib/protocol/service";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";

const SAFE_VOTE_ERRORS = new Set([
  "Comment not found",
  "Cannot vote on your own comment",
]);

export async function OPTIONS(req: NextRequest) {
  return v1CorsPreflight(req);
}

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ commentId: string }> },
) {
  const origin = req.headers.get("origin");
  const rl = await checkRateLimit(`v1:comment:vote:${getClientIp(req)}`, 60, 60);
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds, v1CorsHeaders(origin));
  }

  const { commentId } = await context.params;

  const authed = await getAuthedDbUser(req.headers.get("authorization"));
  if (!authed) {
    return withV1Cors(NextResponse.json({ error: "Unauthorized" }, { status: 401 }), origin);
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return withV1Cors(NextResponse.json({ error: "Invalid JSON" }, { status: 400 }), origin);
  }

  const rawVoteType =
    typeof body === "object" && body !== null
      ? (body as { voteType?: unknown }).voteType
      : undefined;

  if (rawVoteType !== "up" && rawVoteType !== "down") {
    return withV1Cors(
      NextResponse.json({ error: "voteType must be 'up' or 'down'" }, { status: 400 }),
      origin,
    );
  }

  try {
    await voteProtocolComment(commentId, authed.id, rawVoteType);
    const updated = await prisma.protocolComment.findUnique({
      where: { id: commentId },
      select: { score: true },
    });
    return withV1Cors(
      NextResponse.json({ ok: true, score: updated?.score ?? 0 }),
      origin,
    );
  } catch (err) {
    const message =
      err instanceof Error && SAFE_VOTE_ERRORS.has(err.message) ? err.message : "Vote failed";
    const status = message === "Comment not found" ? 404 : 400;
    return withV1Cors(NextResponse.json({ error: message }, { status }), origin);
  }
}
