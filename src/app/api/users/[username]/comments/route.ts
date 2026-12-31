import { NextRequest, NextResponse } from "next/server";
import { applyEdgeCacheHeaders } from "@/lib/api-helpers";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";
import { getUserPublicProfile } from "@/lib/user-comment-history";
import { isValidUsername, normalizeUsername } from "@/lib/username";

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ username: string }> }
) {
  const rl = await checkRateLimit(`users:comments:${getClientIp(req)}`, 60, 60);
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds);
  }

  const { username: raw } = await context.params;
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return NextResponse.json({ error: "Invalid username" }, { status: 400 });
  }
  const username = normalizeUsername(decoded);
  if (!isValidUsername(username)) {
    return NextResponse.json({ error: "Invalid username" }, { status: 400 });
  }

  const profile = await getUserPublicProfile(username);
  if (!profile) {
    return NextResponse.json({ error: "User not found" }, { status: 404 });
  }

  const res = NextResponse.json({
    ...profile,
    totalComments: profile.badgeCatalog.totalComments,
    commentCount: profile.badgeCatalog.totalComments,
  });
  return applyEdgeCacheHeaders(
    res,
    req,
    "public, s-maxage=30, stale-while-revalidate=300",
    { branchesOnAuth: false },
  );
}
