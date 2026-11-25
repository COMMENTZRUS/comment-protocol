import { NextRequest, NextResponse } from "next/server";
import { withV1Cors, v1CorsHeaders } from "@/lib/protocol/cors";
import { targetHash } from "@/lib/protocol/target";
import type { CommentTargetType } from "@/lib/protocol/constants";
import { getTargetIntelligence } from "@/lib/protocol/intelligence";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";

export async function OPTIONS(req: NextRequest) {
  return new NextResponse(null, {
    status: 204,
    headers: v1CorsHeaders(req.headers.get("origin")),
  });
}

export async function GET(req: NextRequest) {
  const origin = req.headers.get("origin");
  const rl = await checkRateLimit(`v1:trust:url:${getClientIp(req)}`, 60, 60);
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds, v1CorsHeaders(origin));
  }

  const url = req.nextUrl.searchParams.get("url")?.trim();
  const appId = req.nextUrl.searchParams.get("appId")?.trim() ?? "topnews";

  if (!url || url.length > 2048) {
    return withV1Cors(NextResponse.json({ error: "url query required" }, { status: 400 }), origin);
  }
  if (!appId || appId.length > 64) {
    return withV1Cors(NextResponse.json({ error: "Invalid appId" }, { status: 400 }), origin);
  }

  const hash = targetHash("url" as CommentTargetType, url);
  const intelligence = await getTargetIntelligence(appId, hash);

  return withV1Cors(
    NextResponse.json({
      url,
      humanVerifiedComments: intelligence.verifiedHumanCount,
      ...intelligence,
    }),
    origin,
  );
}
