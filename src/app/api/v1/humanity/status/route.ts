import { NextRequest, NextResponse } from "next/server";
import {
  extensionBearerRejectedResponse,
  getAuthedPrivyUser,
  isExtensionBearerRejected,
} from "@/lib/auth-user";
import { getHumanVerificationStatus } from "@/lib/poh/human-verification";
import {
  firstPartyCorsHeaders,
  firstPartyCorsPreflight,
  withFirstPartyCors,
} from "@/lib/protocol/cors";
import {
  checkRateLimit,
  getClientIp,
  rateLimitResponse,
} from "@/lib/rate-limit";

export async function OPTIONS(req: NextRequest) {
  return firstPartyCorsPreflight(req);
}

export async function GET(req: NextRequest) {
  const origin = req.headers.get("origin");
  try {
    const ip = getClientIp(req);
    const rl = await checkRateLimit(`humanity-status:${ip}`, 60, 60);
    if (!rl.allowed) {
      return rateLimitResponse(rl.retryAfterSeconds, firstPartyCorsHeaders(origin));
    }

    const authHeader = req.headers.get("authorization");
    if (isExtensionBearerRejected(authHeader)) {
      return extensionBearerRejectedResponse(firstPartyCorsHeaders(origin));
    }

    const user = await getAuthedPrivyUser(authHeader);
    if (!user) {
      return withFirstPartyCors(
        NextResponse.json({ error: "Unauthorized" }, { status: 401 }),
        origin
      );
    }

    const status = await getHumanVerificationStatus(user.id);
    return withFirstPartyCors(NextResponse.json(status), origin);
  } catch (err) {
    console.error("[api/v1/humanity/status] unexpected error:", err);
    return withFirstPartyCors(
      NextResponse.json(
        { error: "Could not load human verification status." },
        { status: 500 }
      ),
      origin
    );
  }
}
