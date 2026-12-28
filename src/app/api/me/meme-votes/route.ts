import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getAuthedDbUser } from "@/lib/auth-user";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";

export async function GET(req: NextRequest) {
  const rl = await checkRateLimit(`me:meme-votes:${getClientIp(req)}`, 120, 60);
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds);
  }

  const user = await getAuthedDbUser(req.headers.get("authorization"));
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const votes = await prisma.memeVote.findMany({
    where: { userId: user.id },
    select: { memeId: true },
  });
  return NextResponse.json({ memeIds: votes.map((v) => v.memeId) });
}
