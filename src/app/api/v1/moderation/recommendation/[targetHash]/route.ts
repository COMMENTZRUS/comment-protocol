import { NextRequest, NextResponse } from "next/server";
import { withV1Cors, v1CorsHeaders } from "@/lib/protocol/cors";
import { getModerationRecommendation } from "@/lib/protocol/moderation-latent";

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: v1CorsHeaders(null) });
}

/** LATENT — moderation recommendation for integrators. No first-party UI. */
export async function GET(
  req: NextRequest,
  context: { params: Promise<{ targetHash: string }> },
) {
  const origin = req.headers.get("origin");
  const { targetHash } = await context.params;
  const appId = req.nextUrl.searchParams.get("appId")?.trim() ?? "topnews";

  if (!/^[a-f0-9]{64}$/.test(targetHash)) {
    return withV1Cors(NextResponse.json({ error: "Invalid targetHash" }, { status: 400 }), origin);
  }

  const recommendation = await getModerationRecommendation(appId, targetHash);
  return withV1Cors(NextResponse.json(recommendation), origin);
}
