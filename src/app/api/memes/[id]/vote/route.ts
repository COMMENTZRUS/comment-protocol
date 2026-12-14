import { NextRequest, NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { getAuthedDbUser } from "@/lib/auth-user";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const rl = await checkRateLimit(`memes:vote:${getClientIp(req)}`, 60, 60);
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds);
  }

  const authedUser = await getAuthedDbUser(req.headers.get("authorization"));
  if (!authedUser) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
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
    if (err instanceof Prisma.PrismaClientKnownRequestError) {
      if (err.code === "P2002") {
        const current = await prisma.meme.findUnique({
          where: { id },
          select: { score: true },
        });
        return NextResponse.json(
          { error: "Already voted", score: current?.score ?? 1 },
          { status: 409 }
        );
      }
      if (err.code === "P2003" || err.code === "P2025") {
        return NextResponse.json({ error: "Meme not found" }, { status: 404 });
      }
    }
    return NextResponse.json({ error: "Vote failed" }, { status: 500 });
  }
}
