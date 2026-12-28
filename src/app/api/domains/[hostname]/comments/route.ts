import { createHash, randomUUID } from "node:crypto";
import { after, NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import {
  commentScopeData,
  loadDomainThreadData,
  parseCommentPostRequest,
  verifyParentInScope,
} from "@/lib/api-helpers";
import {
  apexHostCandidates,
  decodeHostnameParam,
  hostMatchesDomain,
  stripWww,
  targetUrlMatchesHost,
} from "@/lib/hostname";
import { bumpDomainCommentCount } from "@/lib/redis";
import { normalizePageUrl } from "@/lib/page-url";
import { normalizeUrlTarget, targetHash } from "@/lib/protocol/target";
import { checkThreadGate } from "@/lib/protocol/thread-gate";
import { isThreadRef, normalizeCorrelationId } from "@/lib/ecosystem-contracts";

function scheduleAfter(task: () => Promise<unknown>): void {
  try {
    after(async () => {
      try {
        await task();
      } catch {
        // non-fatal counter update
      }
    });
  } catch {
    void task().catch(() => {});
  }
}

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ hostname: string }> }
) {
  const { hostname: raw } = await context.params;
  const hostname = decodeHostnameParam(raw);
  if (!hostname) {
    return NextResponse.json({ error: "Invalid hostname encoding" }, { status: 400 });
  }
  const candidates = apexHostCandidates(hostname);
  const domain = await prisma.domain.findFirst({
    where: { hostname: { in: candidates } },
    include: { pool: true },
    orderBy: { createdAt: "asc" },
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
  const { tree } = await loadDomainThreadData(domain.id, domain.hostname, {
    pageUrl,
    replyId: null,
  });
  const authHeader = req.headers.get("authorization");
  return NextResponse.json(
    {
      domain: {
        id: domain.id,
        hostname: domain.hostname,
        pool: domain.pool,
      },
      comments: tree,
      pageUrl,
      ecosystem: {
        correlationId: correlationId || null,
        threadRef: isThreadRef(threadRef) ? threadRef : null,
      },
    },
    {
      headers: {
        "Cache-Control": authHeader
          ? "private, no-store"
          : "public, s-maxage=15, stale-while-revalidate=60",
        Vary: "Authorization",
      },
    }
  );
}

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ hostname: string }> }
) {
  const { hostname: raw } = await context.params;
  const hostname = decodeHostnameParam(raw);
  if (!hostname) {
    return NextResponse.json({ error: "Invalid hostname encoding" }, { status: 400 });
  }

  const parsedReq = await parseCommentPostRequest(req, {
    rateLimitPrefix: "domains:comments:post",
    limit: 30,
    windowSec: 60,
  });
  if (!parsedReq.ok) {
    return parsedReq.response;
  }
  const { user: authedUser, payload, body: text, parentId } = parsedReq;

  const candidates = apexHostCandidates(hostname);
  const domain = await prisma.domain.findFirst({
    where: { hostname: { in: candidates } },
    orderBy: { createdAt: "asc" },
  });
  if (!domain) {
    return NextResponse.json({ error: "Domain not found" }, { status: 404 });
  }

  const rawPageUrl = payload.pageUrl;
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
    if (!hostMatchesDomain(parsedHost, domain.hostname)) {
      return NextResponse.json(
        { error: "pageUrl hostname must match domain" },
        { status: 400 }
      );
    }
  }
  const threadRefRaw = payload.threadRef;
  const correlationId = normalizeCorrelationId(req.headers.get("x-ecosystem-correlation-id"));

  if (parentId) {
    const validParent = await verifyParentInScope(
      "domainId",
      domain.id,
      parentId,
      pageUrl ? { pageUrl } : undefined
    );
    if (!validParent) {
      // Allow replying directly to a ProtocolComment (e.g., posted via browser extension) on this domain
      const parentProto = await prisma.protocolComment.findFirst({
        where: { id: parentId, hidden: false },
      });
      const apex = stripWww(domain.hostname);
      const matchesDomain = parentProto
        ? parentProto.targetType === "url"
          ? targetUrlMatchesHost(parentProto.targetId, apex)
          : hostMatchesDomain(parentProto.targetId, apex)
        : false;

      let matchesPage = true;
      if (pageUrl && parentProto) {
        const normalizedPageTarget = normalizeUrlTarget(pageUrl);
        const pageTargetHash = targetHash("url", pageUrl);
        matchesPage =
          parentProto.targetHash === pageTargetHash ||
          parentProto.targetId === pageUrl ||
          normalizeUrlTarget(parentProto.targetId) === normalizedPageTarget;
      }

      if (!parentProto || !matchesDomain || !matchesPage) {
        return NextResponse.json({ error: "Parent comment not found" }, { status: 400 });
      }

      // M-V4-07: Enforce ProtocolThreadGate on web replies targeting a ProtocolComment
      const gateRes = await checkThreadGate({
        appId: parentProto.appId,
        targetHash: parentProto.targetHash,
        humanityTier: authedUser.humanityTier,
        reputation: authedUser.protocolReputationScore,
        authorWallet: authedUser.walletAddress?.trim() || undefined,
      });
      if (!gateRes.allowed) {
        return NextResponse.json(
          {
            error: gateRes.reason || "Thread gate requirements not met",
            gate: gateRes.gate,
          },
          { status: 403 }
        );
      }

      const nonce = randomUUID();
      const authorWallet = authedUser.walletAddress?.trim() || `web:${authedUser.id}`;
      const cidHash = createHash("sha256")
        .update(`web-reply:${parentProto.id}:${authedUser.id}:${nonce}:${text}`)
        .digest("hex");

      const protoReply = await prisma.$transaction(async (tx) => {
        const created = await tx.protocolComment.create({
          data: {
            appId: parentProto.appId,
            targetHash: parentProto.targetHash,
            targetType: parentProto.targetType,
            targetId: parentProto.targetId,
            targetDomain: apex,
            categoryTag: parentProto.categoryTag,
            authorWallet,
            userId: authedUser.id,
            parentId: parentProto.id,
            cid: `web_${cidHash.slice(0, 32)}`,
            cidHash,
            signature: `web_sig_${nonce}`,
            nonce,
            body: text,
            bodyFormat: "plain_text",
            client: "comment-protocol-web",
            commentKind: "human",
            score: 1,
            commitmentStatus: "skipped",
          },
        });
        await tx.rewardPool.updateMany({
          where: { domainId: domain.id },
          data: { commentCount: { increment: 1 } },
        });
        return created;
      });

      // M-V4-37: Wrap background Redis increment in Next.js `after()`
      scheduleAfter(() => bumpDomainCommentCount(domain.id));

      return NextResponse.json(
        {
          id: protoReply.id,
          ecosystem: {
            correlationId: correlationId || null,
            threadRef: isThreadRef(threadRefRaw) ? threadRefRaw : null,
          },
        },
        { status: 201 }
      );
    }
  }

  const comment = await prisma.$transaction(async (tx) => {
    const created = await tx.comment.create({
      data: {
        ...commentScopeData("domainId", domain.id),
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

  scheduleAfter(() => bumpDomainCommentCount(domain.id));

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
