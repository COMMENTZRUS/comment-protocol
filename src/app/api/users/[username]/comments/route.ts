import { NextRequest, NextResponse } from "next/server";
import { getUserPublicProfile } from "@/lib/user-comment-history";
import { isValidUsername, normalizeUsername } from "@/lib/username";

export async function GET(
  _req: NextRequest,
  context: { params: Promise<{ username: string }> }
) {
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

  return NextResponse.json({
    ...profile,
    totalComments: profile.badgeCatalog.totalComments,
    commentCount: profile.badgeCatalog.totalComments,
  });
}
