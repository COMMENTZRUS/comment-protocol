import { NextRequest, NextResponse } from "next/server";
import { applyEdgeCacheHeaders } from "@/lib/api-helpers";
import { v1CorsHeaders, v1CorsPreflight, withV1Cors } from "@/lib/protocol/cors";
import { getTargetIntelligence } from "@/lib/protocol/intelligence";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";

export async function OPTIONS(req: NextRequest) {
  return v1CorsPreflight(req);
}

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ targetHash: string }> },
) {
  const origin = req.headers.get("origin");
  const rl = await checkRateLimit(`v1:intelligence:${getClientIp(req)}`, 60, 60);
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds, v1CorsHeaders(origin));
  }

  const { targetHash } = await context.params;
  const appId = req.nextUrl.searchParams.get("appId")?.trim();

  if (!appId || appId.length > 64) {
    return withV1Cors(
      NextResponse.json({ error: "appId query parameter required" }, { status: 400 }),
      origin,
    );
  }

  if (!targetHash || !/^[a-f0-9]{64}$/i.test(targetHash)) {
    return withV1Cors(
      NextResponse.json({ error: "Invalid targetHash" }, { status: 400 }),
      origin,
    );
  }

  const intelligence = await getTargetIntelligence(appId, targetHash);

  return applyEdgeCacheHeaders(
    withV1Cors(
      NextResponse.json({
        ...intelligence,
        humanVerifiedComments: intelligence.verifiedHumanCount,
        reputationWeightedConsensus: null,
      }),
      origin,
    ),
    req,
    "public, s-maxage=30, stale-while-revalidate=120",
  );
}
