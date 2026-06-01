import { NextRequest, NextResponse } from "next/server";
import { withV1Cors, v1CorsHeaders } from "@/lib/protocol/cors";
import { getTargetIntelligence } from "@/lib/protocol/intelligence";

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: v1CorsHeaders(null) });
}

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ targetHash: string }> },
) {
  const origin = req.headers.get("origin");
  const { targetHash } = await context.params;
  const appId = req.nextUrl.searchParams.get("appId")?.trim();

  if (!appId) {
    return withV1Cors(
      NextResponse.json({ error: "appId query parameter required" }, { status: 400 }),
      origin,
    );
  }

  if (!targetHash || targetHash.length !== 64) {
    return withV1Cors(
      NextResponse.json({ error: "Invalid targetHash" }, { status: 400 }),
      origin,
    );
  }

  const intelligence = await getTargetIntelligence(appId, targetHash);

  return withV1Cors(
    NextResponse.json({
      ...intelligence,
      humanVerifiedComments: intelligence.verifiedHumanCount,
      reputationWeightedConsensus: null,
      topCommunityNote: null,
    }),
    origin,
  );
}
