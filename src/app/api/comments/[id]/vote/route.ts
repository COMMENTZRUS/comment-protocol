import { NextRequest, NextResponse } from "next/server";
import { getAuthedDbUser } from "@/lib/auth-user";
import { prisma } from "@/lib/prisma";

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const { id: commentId } = await context.params;
  const voter = await getAuthedDbUser(req.headers.get("authorization"));
  if (!voter) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const comment = await prisma.comment.findUnique({
    where: { id: commentId },
    include: { user: true },
  });
  if (!comment) {
    return NextResponse.json({ error: "Comment not found" }, { status: 404 });
  }
  if (comment.userId === voter.id) {
    return NextResponse.json({ error: "Cannot vote on your own comment" }, { status: 400 });
  }

  const existing = await prisma.commentVote.findUnique({
    where: {
      userId_commentId: { userId: voter.id, commentId },
    },
  });
  if (existing) {
    return NextResponse.json({ error: "Already voted" }, { status: 400 });
  }

  await prisma.$transaction([
    prisma.commentVote.create({
      data: { userId: voter.id, commentId },
    }),
    prisma.comment.update({
      where: { id: commentId },
      data: { score: { increment: 1 } },
    }),
    prisma.user.update({
      where: { id: comment.userId },
      data: { karma: { increment: 1 } },
    }),
  ]);

  const fresh = await prisma.comment.findUnique({
    where: { id: commentId },
    select: { score: true },
  });
  return NextResponse.json({ score: fresh?.score ?? comment.score + 1 });
}
