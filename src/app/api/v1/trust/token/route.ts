import { NextRequest, NextResponse } from "next/server";
import { v1CorsHeaders, v1CorsPreflight, withV1Cors } from "@/lib/protocol/cors";
import { targetHash } from "@/lib/protocol/target";
import { getTargetIntelligence } from "@/lib/protocol/intelligence";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";

export async function OPTIONS(req: NextRequest) {
  return v1CorsPreflight(req);
}

export async function GET(req: NextRequest) {
  const origin = req.headers.get("origin");
  const rl = await checkRateLimit(`v1:trust:token:${getClientIp(req)}`, 60, 60);
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds, v1CorsHeaders(origin));
  }

  const mint = req.nextUrl.searchParams.get("mint")?.trim();
  const appId = req.nextUrl.searchParams.get("appId")?.trim() ?? "topnews";

  if (!mint || mint.length > 128) {
    return withV1Cors(NextResponse.json({ error: "mint query required" }, { status: 400 }), origin);
  }
  if (!appId || appId.length > 64) {
    return withV1Cors(NextResponse.json({ error: "Invalid appId" }, { status: 400 }), origin);
  }

  const hash = targetHash("token_mint", mint);
  const intelligence = await getTargetIntelligence(appId, hash);

  return withV1Cors(
    NextResponse.json({
      mint,
      targetType: "token_mint",
      humanVerifiedComments: intelligence.verifiedHumanCount,
      ...intelligence,
    }),
    origin,
  );
}
