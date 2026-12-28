import { NextRequest, NextResponse } from "next/server";
import { v1CorsHeaders, v1CorsPreflight, withV1Cors } from "@/lib/protocol/cors";
import {
  getReputationPassport,
  sanitizePublicReputationPassport,
  verifyL2SyncBearer,
} from "@/lib/protocol/reputation";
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

  // M-V4-17: Gate internal userId/ownerId & Sybil/cross-identity fields strictly behind L2 sync auth
  const authHeader = req.headers.get("authorization");
  const isL2Authed = verifyL2SyncBearer(authHeader);
  const payload = isL2Authed ? passport : sanitizePublicReputationPassport(passport);

  const res = NextResponse.json({ ...payload, latent: false });
  res.headers.set(
    "Cache-Control",
    isL2Authed || Boolean(authHeader?.trim())
      ? "private, no-store"
      : "public, s-maxage=30, stale-while-revalidate=120",
  );
  withV1Cors(res, origin);
  res.headers.set("Vary", "Origin, Authorization");
  return res;
}
