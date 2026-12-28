import { NextRequest, NextResponse } from "next/server";
import { getAuthedDbUser } from "@/lib/auth-user";
import { computeUserBadges } from "@/lib/badges";
import { v1CorsHeaders, v1CorsPreflight, withV1Cors } from "@/lib/protocol/cors";
import {
  checkRateLimit,
  getClientIp,
  rateLimitResponse,
} from "@/lib/rate-limit";

export async function OPTIONS(req: NextRequest) {
  return v1CorsPreflight(req);
}

export async function GET(req: NextRequest) {
  const origin = req.headers.get("origin");
  const rl = await checkRateLimit(`v1:users-me-badges:${getClientIp(req)}`, 60, 60);
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds, v1CorsHeaders(origin));
  }

  const user = await getAuthedDbUser(req.headers.get("authorization"));
  if (!user) {
    return withV1Cors(
      NextResponse.json({ error: "Unauthorized" }, { status: 401 }),
      origin,
    );
  }

  const bypassCache = req.nextUrl.searchParams.get("refresh") === "1";
  if (bypassCache) {
    // M-V4-10: Tighter rate limit on forced cache-bust refreshes (5 req / 60s per user+IP).
    const refreshRl = await checkRateLimit(
      `v1:users-me-badges:refresh:${user.id}:${getClientIp(req)}`,
      5,
      60,
    );
    if (!refreshRl.allowed) {
      return rateLimitResponse(refreshRl.retryAfterSeconds, v1CorsHeaders(origin));
    }
  }
  const payload = await computeUserBadges(user.id, {
    includePrivy: true,
    bypassCache,
  });

  const res = NextResponse.json(payload);
  res.headers.set("Cache-Control", "private, no-store");
  return withV1Cors(res, origin);
}
