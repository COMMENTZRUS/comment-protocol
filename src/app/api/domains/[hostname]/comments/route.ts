import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getAuthedDbUser } from "@/lib/auth-user";
import { bumpDomainCommentCount } from "@/lib/redis";
import { buildCommentTree } from "@/lib/comments";
import { normalizePageUrl } from "@/lib/page-url";
import { isThreadRef, normalizeCorrelationId } from "@/lib/ecosystem-contracts";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";

function normalizeHostname(raw: string): string | null {
  try {
    return decodeURIComponent(raw).toLowerCase();
  } catch {
    return null;
  }
}

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ hostname: string }> }
) {
  const { hostname: raw } = await context.params;
  const hostname = normalizeHostname(raw);
  if (!hostname) {
    return NextResponse.json({ error: "Invalid hostname encoding" }, { status: 400 });
  }
  const domain = await prisma.domain.findUnique({
    where: { hostname },
    include: { pool: true },
  });
  if (!domain) {
    return NextResponse.json({ error: "Domain not found" }, { status: 404 });
  }
  const pageUrl = normalizePageUrl(req.nextUrl.searchParams.get("pageUrl"));
  const correlationId = normalizeCorrelationId(req.headers.get("x-ecosystem-correlation-id"));
  const threadRefRaw = req.nextUrl.searchParams.get("threadRef");
  let threadRef: unknown = null;
  if (threadRefRaw) {
    try {
      threadRef = JSON.parse(threadRefRaw);
    } catch {
      threadRef = null;
    }
  }
  const rows = await prisma.comment.findMany({
    where: {
      domainId: domain.id,
      ...(pageUrl ? { pageUrl } : {}),
      mapPlaceId: null,
      starObjectId: null,
      kalshiMarketId: null,
      chainTransactionId: null,
    },
    include: { user: { select: { id: true, username: true, karma: true } } },
    orderBy: { createdAt: "asc" },
    take: 500,
  });
  return NextResponse.json({
    domain: {
      id: domain.id,
      hostname: domain.hostname,
      pool: domain.pool,
    },
    comments: buildCommentTree(rows),
    pageUrl,
    ecosystem: {
      correlationId: correlationId || null,
      threadRef: isThreadRef(threadRef) ? threadRef : null,
    },
  });
}

const MAX_BODY = 8000;

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ hostname: string }> }
) {
  const ipRl = await checkRateLimit(`comments:domain:ip:${getClientIp(req)}`, 30, 60);
  if (!ipRl.allowed) {
    return rateLimitResponse(ipRl.retryAfterSeconds);
  }

  const { hostname: raw } = await context.params;
  const hostname = normalizeHostname(raw);
  if (!hostname) {
    return NextResponse.json({ error: "Invalid hostname encoding" }, { status: 400 });
  }
  const authedUser = await getAuthedDbUser(req.headers.get("authorization"));
  if (!authedUser) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const userRl = await checkRateLimit(`comments:domain:user:${authedUser.id}`, 15, 60);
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
    typeof (body as { body?: unknown }).body !== "string"
  ) {
    return NextResponse.json({ error: "Expected { body: string }" }, { status: 400 });
  }
  const text = (body as { body: string; parentId?: unknown }).body.trim();
  const parentIdRaw = (body as { parentId?: unknown }).parentId;
  const rawPageUrl = (body as { pageUrl?: unknown }).pageUrl;
  const pageUrl = normalizePageUrl(rawPageUrl);
  if (rawPageUrl !== undefined && rawPageUrl !== null && rawPageUrl !== "") {
    if (!pageUrl) {
      return NextResponse.json({ error: "Invalid pageUrl" }, { status: 400 });
    }
    let parsedHost: string;
    try {
      parsedHost = new URL(pageUrl).hostname.toLowerCase();
    } catch {
      return NextResponse.json({ error: "Invalid pageUrl" }, { status: 400 });
    }
    if (parsedHost !== hostname && !parsedHost.endsWith(`.${hostname}`)) {
      return NextResponse.json(
        { error: "pageUrl hostname must match domain" },
        { status: 400 }
      );
    }
  }
  const threadRefRaw = (body as { threadRef?: unknown }).threadRef;
  const correlationId = normalizeCorrelationId(req.headers.get("x-ecosystem-correlation-id"));
  const parentId =
    typeof parentIdRaw === "string" && parentIdRaw.length > 0 ? parentIdRaw : null;

  if (text.length === 0 || text.length > MAX_BODY) {
    return NextResponse.json(
      { error: `Body must be 1–${MAX_BODY} characters` },
      { status: 400 }
    );
  }

  const domain = await prisma.domain.findUnique({ where: { hostname } });
  if (!domain) {
    return NextResponse.json({ error: "Domain not found" }, { status: 404 });
  }

  if (parentId) {
    const parent = await prisma.comment.findFirst({
      where: {
        id: parentId,
        domainId: domain.id,
        ...(pageUrl ? { pageUrl } : {}),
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

  const comment = await prisma.$transaction(async (tx) => {
    const created = await tx.comment.create({
      data: {
        domainId: domain.id,
        mapPlaceId: null,
        starObjectId: null,
        kalshiMarketId: null,
        chainTransactionId: null,
        pageUrl,
        userId: authedUser.id,
        parentId,
        body: text,
        score: 1,
      },
    });
    await tx.rewardPool.updateMany({
      where: { domainId: domain.id },
      data: { commentCount: { increment: 1 } },
    });
    return created;
  });

  void bumpDomainCommentCount(domain.id);

  return NextResponse.json(
    {
      id: comment.id,
      ecosystem: {
        correlationId: correlationId || null,
        threadRef: isThreadRef(threadRefRaw) ? threadRefRaw : null,
      },
    },
    { status: 201 }
  );
}
