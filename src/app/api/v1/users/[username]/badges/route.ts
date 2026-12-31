import { NextRequest, NextResponse } from "next/server";
import { applyEdgeCacheHeaders } from "@/lib/api-helpers";
import { computeUserBadges } from "@/lib/badges";
import { prisma } from "@/lib/prisma";
import { v1CorsHeaders, v1CorsPreflight, withV1Cors } from "@/lib/protocol/cors";
import {
  checkRateLimit,
  getClientIp,
  rateLimitResponse,
} from "@/lib/rate-limit";

export async function OPTIONS(req: NextRequest) {
  return v1CorsPreflight(req);
}

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ username: string }> },
) {
  const origin = req.headers.get("origin");
  const rl = await checkRateLimit(`v1:users-badges:${getClientIp(req)}`, 60, 60);
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds, v1CorsHeaders(origin));
  }

  const { username: raw } = await context.params;
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw).trim();
  } catch {
    return withV1Cors(
      NextResponse.json({ error: "Invalid username" }, { status: 400 }),
      origin,
    );
  }

  if (!decoded || decoded.length > 64) {
    return withV1Cors(
      NextResponse.json({ error: "Invalid username" }, { status: 400 }),
      origin,
    );
  }

  // M-V4-37: Usernames are normalized lowercase at write time; use exact equality to hit the unique index.
  const user = await prisma.user.findFirst({
    where: {
      username: decoded.toLowerCase(),
    },
    select: {
      id: true,
      username: true,
    },
  });

  if (!user || !user.username) {
    return withV1Cors(
      NextResponse.json({ error: "User not found" }, { status: 404 }),
      origin,
    );
  }

  const badgeCatalog = await computeUserBadges(user.id, { includePrivy: true });

  const res = withV1Cors(
    NextResponse.json({
      ...badgeCatalog,
      username: user.username,
    }),
    origin,
  );
  return applyEdgeCacheHeaders(
    res,
    req,
    "public, s-maxage=30, stale-while-revalidate=60",
    { branchesOnAuth: false },
  );
}
