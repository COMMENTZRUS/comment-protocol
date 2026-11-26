import { NextRequest, NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { getAuthedDbUser } from "@/lib/auth-user";
import { prisma } from "@/lib/prisma";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const ipRl = await checkRateLimit(`votes:comment:ip:${getClientIp(req)}`, 60, 60);
  if (!ipRl.allowed) {
    return rateLimitResponse(ipRl.retryAfterSeconds);
  }

  const { id: commentId } = await context.params;
  const voter = await getAuthedDbUser(req.headers.get("authorization"));
  if (!voter) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const userRl = await checkRateLimit(`votes:comment:user:${voter.id}`, 30, 60);
  if (!userRl.allowed) {
    return rateLimitResponse(userRl.retryAfterSeconds);
  }

  const comment = await prisma.comment.findUnique({
    where: { id: commentId },
    select: { id: true, userId: true, score: true },
  });
  if (!comment) {
    return NextResponse.json({ error: "Comment not found" }, { status: 404 });
  }
  if (comment.userId === voter.id) {
    return NextResponse.json({ error: "Cannot vote on your own comment" }, { status: 400 });
  }

  try {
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
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      return NextResponse.json({ error: "Already voted" }, { status: 409 });
    }
    throw err;
  }

  const fresh = await prisma.comment.findUnique({
    where: { id: commentId },
    select: { score: true },
  });
  return NextResponse.json({ score: fresh?.score ?? comment.score + 1 });
}
