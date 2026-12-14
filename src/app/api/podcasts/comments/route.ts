import { NextRequest, NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import {
  commentScopeData,
  fetchScopedComments,
  parseCommentPostRequest,
  verifyParentInScope,
} from "@/lib/api-helpers";

export async function GET(req: NextRequest) {
  const podcastId = (req.nextUrl.searchParams.get("podcastId") ?? "").trim();
  if (!podcastId) {
    return NextResponse.json({ error: "podcastId required" }, { status: 400 });
  }
  const podcast = await prisma.podcast.findUnique({ where: { id: podcastId } });
  if (!podcast) {
    return NextResponse.json({ error: "Podcast not found" }, { status: 404 });
  }
  const { tree } = await fetchScopedComments("podcastId", podcast.id);
  return NextResponse.json({ podcast, comments: tree });
}

export async function POST(req: NextRequest) {
  const parsedReq = await parseCommentPostRequest(req, {
    rateLimitPrefix: "podcasts:comments:post",
    limit: 30,
    windowSec: 60,
  });
  if (!parsedReq.ok) {
    return parsedReq.response;
  }
  const { user, payload, body: text, parentId } = parsedReq;

  const podcastId = typeof payload.podcastId === "string" ? payload.podcastId.trim() : "";
  if (!podcastId) {
    return NextResponse.json(
      { error: "Expected { podcastId: string, body: string }" },
      { status: 400 }
    );
  }
  const podcast = await prisma.podcast.findUnique({ where: { id: podcastId } });
  if (!podcast) {
    return NextResponse.json({ error: "Podcast not found" }, { status: 404 });
  }
  if (parentId) {
    const validParent = await verifyParentInScope("podcastId", podcast.id, parentId);
    if (!validParent) {
      return NextResponse.json({ error: "Parent comment not found" }, { status: 400 });
    }
  }
  try {
    const comment = await prisma.comment.create({
      data: {
        ...commentScopeData("podcastId", podcast.id),
        userId: user.id,
        parentId,
        body: text,
        score: 1,
      },
    });
    return NextResponse.json({ id: comment.id }, { status: 201 });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      return NextResponse.json({ error: "Duplicate comment conflict" }, { status: 409 });
    }
    throw err;
  }
}
