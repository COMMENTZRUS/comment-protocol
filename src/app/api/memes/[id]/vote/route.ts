import { NextRequest, NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { getAuthedDbUser } from "@/lib/auth-user";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const ipRl = await checkRateLimit(`votes:meme:ip:${getClientIp(req)}`, 60, 60);
  if (!ipRl.allowed) {
    return rateLimitResponse(ipRl.retryAfterSeconds);
  }

  const authedUser = await getAuthedDbUser(req.headers.get("authorization"));
  if (!authedUser) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const userRl = await checkRateLimit(`votes:meme:user:${authedUser.id}`, 30, 60);
  if (!userRl.allowed) {
    return rateLimitResponse(userRl.retryAfterSeconds);
  }

  const { id } = await context.params;
  const meme = await prisma.meme.findUnique({
    where: { id },
    select: { id: true, userId: true },
  });
  if (!meme) {
    return NextResponse.json({ error: "Meme not found" }, { status: 404 });
  }
  if (meme.userId === authedUser.id) {
    return NextResponse.json(
      { error: "Cannot vote on your own meme" },
      { status: 400 }
    );
  }

  try {
    const result = await prisma.$transaction(async (tx) => {
      await tx.memeVote.create({
        data: {
          memeId: id,
          userId: authedUser.id,
        },
      });
      const updated = await tx.meme.update({
        where: { id },
        data: { score: { increment: 1 } },
        select: { score: true },
      });
      return updated;
    });
    return NextResponse.json({ score: result.score }, { status: 200 });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      const current = await prisma.meme.findUnique({
        where: { id },
        select: { score: true },
      });
      return NextResponse.json(
        { error: "Already voted", score: current?.score ?? 1 },
        { status: 409 }
      );
    }
    return NextResponse.json({ error: "Vote failed" }, { status: 500 });
  }
}
