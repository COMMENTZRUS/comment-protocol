import { NextRequest, NextResponse } from "next/server";
import { applyEdgeCacheHeaders } from "@/lib/api-helpers";
import { v1CorsHeaders, v1CorsPreflight, withV1Cors } from "@/lib/protocol/cors";
import { getTopCommenters } from "@/lib/protocol/top-commenters";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";

export async function OPTIONS(req: NextRequest) {
  return v1CorsPreflight(req);
}

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ appId: string }> },
) {
  const origin = req.headers.get("origin");
  const rl = await checkRateLimit(
    `v1:apps:top-commenters:${getClientIp(req)}`,
    60,
    60,
  );
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds, v1CorsHeaders(origin));
  }

  const { appId } = await context.params;
  const rawLimit = Number(req.nextUrl.searchParams.get("limit") ?? "20");
  const limit = Number.isFinite(rawLimit)
    ? Math.min(100, Math.max(1, Math.trunc(rawLimit)))
    : 20;
  const category = req.nextUrl.searchParams.get("category")?.trim() || null;

  const commenters = await getTopCommenters(appId, limit, category);
  const res = withV1Cors(NextResponse.json({ appId, commenters }), origin);
  return applyEdgeCacheHeaders(
    res,
    req,
    "public, s-maxage=60, stale-while-revalidate=600",
  );
}
