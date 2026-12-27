import { NextRequest, NextResponse } from "next/server";
import { v1CorsHeaders, v1CorsPreflight, withV1Cors } from "@/lib/protocol/cors";
import { getReputationPassport } from "@/lib/protocol/reputation";
import { isValidEthAddress, isValidSolanaPubkey } from "@/lib/protocol/signature";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";

export async function OPTIONS(req: NextRequest) {
  return v1CorsPreflight(req);
}

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ wallet: string }> },
) {
  const origin = req.headers.get("origin");
  const rl = await checkRateLimit(`v1:reputation:${getClientIp(req)}`, 60, 60);
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds, v1CorsHeaders(origin));
  }

  const { wallet } = await context.params;

  if (!wallet || (!isValidSolanaPubkey(wallet) && !isValidEthAddress(wallet))) {
    return withV1Cors(NextResponse.json({ error: "Invalid wallet" }, { status: 400 }), origin);
  }

  const passport = await getReputationPassport(wallet);
  if (!passport) {
    return withV1Cors(NextResponse.json({ error: "Not found" }, { status: 404 }), origin);
  }

  return withV1Cors(NextResponse.json({ ...passport, latent: false }), origin);
}
