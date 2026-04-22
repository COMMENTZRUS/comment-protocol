import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getAuthedDbUser } from "@/lib/auth-user";

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const authedUser = await getAuthedDbUser(req.headers.get("authorization"));
  if (!authedUser) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { id } = await context.params;
  const meme = await prisma.meme.findUnique({ where: { id }, select: { id: true } });
  if (!meme) {
    return NextResponse.json({ error: "Meme not found" }, { status: 404 });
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
  } catch {
    const existing = await prisma.memeVote.findFirst({
      where: { memeId: id, userId: authedUser.id },
      select: { id: true },
    });
    if (existing) {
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
