import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import {
  commentScopeData,
  fetchScopedComments,
  parseCommentPostRequest,
  verifyParentInScope,
} from "@/lib/api-helpers";

export async function GET(
  _req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;

  const meme = await prisma.meme.findUnique({ where: { id } });
  if (!meme) {
    return NextResponse.json({ error: "Meme not found" }, { status: 404 });
  }

  const { tree } = await fetchScopedComments("memeId", meme.id);

  return NextResponse.json({
    meme: {
      id: meme.id,
      title: meme.title,
      imageUrl: meme.imageUrl,
      createdAt: meme.createdAt.toISOString(),
    },
    comments: tree,
  });
}

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  const parsedReq = await parseCommentPostRequest(req, {
    rateLimitPrefix: "memes:comments:post",
    limit: 30,
    windowSec: 60,
  });
  if (!parsedReq.ok) {
    return parsedReq.response;
  }
  const { user: authedUser, body: text, parentId } = parsedReq;

  const meme = await prisma.meme.findUnique({ where: { id } });
  if (!meme) {
    return NextResponse.json({ error: "Meme not found" }, { status: 404 });
  }

  if (parentId) {
    const validParent = await verifyParentInScope("memeId", meme.id, parentId);
    if (!validParent) {
      return NextResponse.json({ error: "Parent comment not found" }, { status: 400 });
    }
  }

  const comment = await prisma.comment.create({
    data: {
      ...commentScopeData("memeId", meme.id),
      userId: authedUser.id,
      parentId,
      body: text,
      score: 1,
    },
  });

  return NextResponse.json({ id: comment.id }, { status: 201 });
}

