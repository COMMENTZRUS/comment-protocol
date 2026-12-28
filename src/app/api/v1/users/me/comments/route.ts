import { NextRequest, NextResponse } from "next/server";
import { getAuthedDbUser } from "@/lib/auth-user";
import { v1CorsHeaders, v1CorsPreflight, withV1Cors } from "@/lib/protocol/cors";
import { getCommentsByUserId } from "@/lib/protocol/service";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";

export async function OPTIONS(req: NextRequest) {
  return v1CorsPreflight(req);
}

export async function GET(req: NextRequest) {
  const origin = req.headers.get("origin");
  const rl = await checkRateLimit(`v1:users-me-comments:${getClientIp(req)}`, 60, 60);
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds, v1CorsHeaders(origin));
  }

  const authed = await getAuthedDbUser(req.headers.get("authorization"));
  if (!authed) {
    return withV1Cors(NextResponse.json({ error: "Unauthorized" }, { status: 401 }), origin);
  }

  const comments = await getCommentsByUserId(authed.id);
  const res = withV1Cors(
    NextResponse.json({
      privyDid: authed.privyDid,
      username: authed.username,
      comments,
    }),
    origin,
  );
  res.headers.set("Cache-Control", "private, no-store");
  return res;
}
