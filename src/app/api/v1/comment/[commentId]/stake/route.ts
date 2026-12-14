import { NextRequest, NextResponse } from "next/server";
import { getAuthedDbUser } from "@/lib/auth-user";
import { prisma } from "@/lib/prisma";
import { v1CorsHeaders, v1CorsPreflight, withV1Cors } from "@/lib/protocol/cors";
import {
  createStakedClaim,
  getStakesForComment,
  StakeError,
} from "@/lib/protocol/staked-claims";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";

export async function OPTIONS(req: NextRequest) {
  return v1CorsPreflight(req);
}

/** LATENT — list reputation-backed stakes on a comment. */
export async function GET(
  req: NextRequest,
  context: { params: Promise<{ commentId: string }> },
) {
  const origin = req.headers.get("origin");
  const { commentId } = await context.params;

  const comment = await prisma.protocolComment.findUnique({
    where: { id: commentId },
    select: { id: true, hidden: true },
  });
  if (!comment || comment.hidden) {
    return withV1Cors(NextResponse.json({ error: "Comment not found" }, { status: 404 }), origin);
  }

  const stakes = await getStakesForComment(commentId);
  return withV1Cors(
    NextResponse.json({
      commentId,
      stakes: stakes.map((s) => ({
        id: s.id,
        commentId: s.commentId,
        stakerWallet: s.stakerWallet,
        stakeReputation: s.stakeReputation,
        status: s.status,
        slashedAt: s.slashedAt?.toISOString() ?? null,
        createdAt: s.createdAt.toISOString(),
      })),
      latent: true,
    }),
    origin,
  );
}

/** LATENT — stake reputation behind your own comment (reputation-backed, not token). */
export async function POST(
  req: NextRequest,
  context: { params: Promise<{ commentId: string }> },
) {
  const origin = req.headers.get("origin");
  const rl = await checkRateLimit(`v1:comment:stake:${getClientIp(req)}`, 20, 60);
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds, v1CorsHeaders(origin));
  }

  const { commentId } = await context.params;
  const user = await getAuthedDbUser(req.headers.get("authorization"));
  if (!user) {
    return withV1Cors(NextResponse.json({ error: "Unauthorized" }, { status: 401 }), origin);
  }

  if (!user.walletAddress) {
    return withV1Cors(
      NextResponse.json({ error: "Linked wallet required to stake" }, { status: 400 }),
      origin,
    );
  }

  const body = (await req.json().catch(() => null)) as {
    stakeReputation?: unknown;
  } | null;

  if (typeof body?.stakeReputation !== "number" || !Number.isInteger(body.stakeReputation)) {
    return withV1Cors(
      NextResponse.json({ error: "stakeReputation must be an integer" }, { status: 400 }),
      origin,
    );
  }

  try {
    const stake = await createStakedClaim({
      commentId,
      stakerWallet: user.walletAddress,
      userId: user.id,
      stakeReputation: body.stakeReputation,
    });
    return withV1Cors(NextResponse.json({ stake, latent: true }, { status: 201 }), origin);
  } catch (e) {
    if (e instanceof StakeError) {
      return withV1Cors(NextResponse.json({ error: e.message }, { status: e.status }), origin);
    }
    return withV1Cors(NextResponse.json({ error: "Stake failed" }, { status: 500 }), origin);
  }
}
