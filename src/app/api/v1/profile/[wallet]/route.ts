import { NextRequest, NextResponse } from "next/server";
import { withV1Cors, v1CorsHeaders } from "@/lib/protocol/cors";
import { isValidSolanaPubkey } from "@/lib/protocol/signature";
import { getProfileStatus } from "@/lib/protocol/profile";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";

export async function OPTIONS(req: NextRequest) {
  return new NextResponse(null, { status: 204, headers: v1CorsHeaders(req.headers.get("origin")) });
}

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ wallet: string }> },
) {
  const origin = req.headers.get("origin");
  const ip = getClientIp(req);
  const rl = await checkRateLimit(`profile-status:${ip}`, 60, 60);
  if (!rl.allowed) {
    return withV1Cors(rateLimitResponse(rl.retryAfterSeconds), origin);
  }

  const { wallet } = await context.params;

  if (!isValidSolanaPubkey(wallet)) {
    return withV1Cors(NextResponse.json({ error: "Invalid wallet" }, { status: 400 }), origin);
  }

  const status = await getProfileStatus(wallet);
  return withV1Cors(NextResponse.json(status), origin);
}
