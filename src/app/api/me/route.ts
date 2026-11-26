import { NextRequest, NextResponse } from "next/server";
import { getAuthedDbUser } from "@/lib/auth-user";
import { prisma } from "@/lib/prisma";
import { isValidUsername, normalizeUsername } from "@/lib/username";
import { getEarnedBadges } from "@/lib/badges";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";

export async function GET(req: NextRequest) {
  const user = await getAuthedDbUser(req.headers.get("authorization"));
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  return NextResponse.json({
    id: user.id,
    username: user.username,
    karma: user.karma,
    badges: getEarnedBadges(user.karma ?? 0),
  });
}

export async function PATCH(req: NextRequest) {
  const ipRl = await checkRateLimit(`me:patch:ip:${getClientIp(req)}`, 20, 60);
  if (!ipRl.allowed) {
    return rateLimitResponse(ipRl.retryAfterSeconds);
  }

  const user = await getAuthedDbUser(req.headers.get("authorization"));
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const userRl = await checkRateLimit(`me:patch:user:${user.id}`, 10, 60);
  if (!userRl.allowed) {
    return rateLimitResponse(userRl.retryAfterSeconds);
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }
  if (
    typeof body !== "object" ||
    body === null ||
    typeof (body as { username?: unknown }).username !== "string"
  ) {
    return NextResponse.json({ error: "Expected { username: string }" }, { status: 400 });
  }
  const u = normalizeUsername((body as { username: string }).username);
  if (!isValidUsername(u)) {
    return NextResponse.json(
      { error: "Username must be 3–20 chars: letters, numbers, _ or -" },
      { status: 400 }
    );
  }

  try {
    const updated = await prisma.user.update({
      where: { id: user.id },
      data: { username: u },
    });
    return NextResponse.json({
      id: updated.id,
      username: updated.username,
      karma: updated.karma,
      badges: getEarnedBadges(updated.karma ?? 0),
    });
  } catch (e: unknown) {
    const code = e && typeof e === "object" && "code" in e ? (e as { code: string }).code : "";
    if (code === "P2002") {
      return NextResponse.json({ error: "Username already taken" }, { status: 409 });
    }
    throw e;
  }
}
