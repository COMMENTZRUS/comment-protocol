import { NextRequest, NextResponse } from "next/server";
import { getAuthedDbUser } from "@/lib/auth-user";
import { withV1Cors, v1CorsHeaders } from "@/lib/protocol/cors";
import { isValidSolanaPubkey } from "@/lib/protocol/signature";
import {
  createStakedClaim,
  getStakesForComment,
} from "@/lib/protocol/staked-claims";

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: v1CorsHeaders(null) });
}

/** LATENT — list reputation-backed stakes on a comment. */
export async function GET(
  req: NextRequest,
  context: { params: Promise<{ commentId: string }> },
) {
  const origin = req.headers.get("origin");
  const { commentId } = await context.params;
  const stakes = await getStakesForComment(commentId);
  return withV1Cors(
    NextResponse.json({
      commentId,
      stakes: stakes.map((s) => ({
        ...s,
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
  const { commentId } = await context.params;
  const user = await getAuthedDbUser(req.headers.get("authorization"));
  if (!user) {
    return withV1Cors(NextResponse.json({ error: "Unauthorized" }, { status: 401 }), origin);
  }

  const body = (await req.json().catch(() => null)) as {
    wallet?: string;
    stakeReputation?: number;
  } | null;

  if (!body?.wallet || !isValidSolanaPubkey(body.wallet)) {
    return withV1Cors(NextResponse.json({ error: "Invalid wallet" }, { status: 400 }), origin);
  }
  if (typeof body.stakeReputation !== "number") {
    return withV1Cors(NextResponse.json({ error: "stakeReputation required" }, { status: 400 }), origin);
  }

  try {
    const stake = await createStakedClaim({
      commentId,
      stakerWallet: body.wallet,
      userId: user.id,
      stakeReputation: body.stakeReputation,
    });
    return withV1Cors(NextResponse.json({ stake, latent: true }, { status: 201 }), origin);
  } catch (e) {
    const msg = e instanceof Error ? e.message : "Stake failed";
    return withV1Cors(NextResponse.json({ error: msg }, { status: 400 }), origin);
  }
}
