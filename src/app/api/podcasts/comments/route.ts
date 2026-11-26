import { NextRequest, NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { getAuthedDbUser } from "@/lib/auth-user";
import { buildCommentTree } from "@/lib/comments";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";

const MAX_BODY = 8000;

export async function GET(req: NextRequest) {
  const podcastId = (req.nextUrl.searchParams.get("podcastId") ?? "").trim();
  if (!podcastId) {
    return NextResponse.json({ error: "podcastId required" }, { status: 400 });
  }
  const podcast = await prisma.podcast.findUnique({ where: { id: podcastId } });
  if (!podcast) {
    return NextResponse.json({ error: "Podcast not found" }, { status: 404 });
  }
  const rows = await prisma.comment.findMany({
    where: {
      podcastId: podcast.id,
      domainId: null,
      mapPlaceId: null,
      starObjectId: null,
      kalshiMarketId: null,
      chainTransactionId: null,
    },
    include: {
      user: {
        select: {
          id: true,
          username: true,
          karma: true,
          humanityTier: true,
          protocolReputationScore: true,
        },
      },
    },
    orderBy: { createdAt: "asc" },
    take: 500,
  });
  return NextResponse.json({ podcast, comments: buildCommentTree(rows) });
}

export async function POST(req: NextRequest) {
  const ipRl = await checkRateLimit(`comments:podcast:ip:${getClientIp(req)}`, 30, 60);
  if (!ipRl.allowed) {
    return rateLimitResponse(ipRl.retryAfterSeconds);
  }

  const user = await getAuthedDbUser(req.headers.get("authorization"));
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const userRl = await checkRateLimit(`comments:podcast:user:${user.id}`, 15, 60);
  if (!userRl.allowed) {
    return rateLimitResponse(userRl.retryAfterSeconds);
  }
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }
  if (typeof body !== "object" || body === null) {
    return NextResponse.json({ error: "Invalid body" }, { status: 400 });
  }
  const payload = body as { podcastId?: unknown; body?: unknown; parentId?: unknown };
  if (typeof payload.podcastId !== "string" || typeof payload.body !== "string") {
    return NextResponse.json(
      { error: "Expected { podcastId: string, body: string }" },
      { status: 400 }
    );
  }
  const text = payload.body.trim();
  if (!text || text.length > MAX_BODY) {
    return NextResponse.json({ error: `Body must be 1-${MAX_BODY} characters` }, { status: 400 });
  }
  const podcast = await prisma.podcast.findUnique({ where: { id: payload.podcastId } });
  if (!podcast) {
    return NextResponse.json({ error: "Podcast not found" }, { status: 404 });
  }
  const parentIdRaw = payload.parentId;
  const parentId = typeof parentIdRaw === "string" && parentIdRaw.length > 0 ? parentIdRaw : null;
  if (parentId) {
    const parent = await prisma.comment.findFirst({
      where: {
        id: parentId,
        podcastId: podcast.id,
        domainId: null,
        mapPlaceId: null,
        starObjectId: null,
        kalshiMarketId: null,
        chainTransactionId: null,
      },
    });
    if (!parent) {
      return NextResponse.json({ error: "Parent comment not found" }, { status: 400 });
    }
  }
  try {
    const comment = await prisma.comment.create({
      data: {
        podcastId: podcast.id,
        domainId: null,
        mapPlaceId: null,
        starObjectId: null,
        kalshiMarketId: null,
        chainTransactionId: null,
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
