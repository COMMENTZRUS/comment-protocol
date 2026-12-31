import { NextRequest, NextResponse } from "next/server";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { getAuthedDbUser } from "@/lib/auth-user";
import { computeAuthorBadgeSummariesBatch } from "@/lib/badges";
import {
  buildCommentTree,
  buildUnifiedDomainCommentTree,
  enrichCommentTreeWithBadges,
} from "@/lib/comments";
import {
  apexHostCandidates,
  stripWww,
  targetUrlMatchesHost,
} from "@/lib/hostname";
import { normalizeUrlTarget, targetHash } from "@/lib/protocol/target";
import { withPublicCachedCors, withV1Cors } from "@/lib/protocol/cors";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";

/**
 * Applies CDN edge caching & CORS headers to public GET responses (C-V4-12, H-13).
 * - Whenever an `Authorization` header is present, forces `Cache-Control: private, no-store`,
 *   applies allowlisted reflected `Origin` CORS (`withV1Cors`), and sets `Vary: Origin, Authorization`.
 * - For unauthenticated public GET responses (`!hasAuth`), emits `Access-Control-Allow-Origin: *`
 *   and OMITS `Origin` from `Vary` so multi-origin & Firefox extension traffic shares one CDN cache
 *   entry without cache-busting amplification. Keeps `Vary: Authorization` ONLY when `branchesOnAuth`
 *   is true (routes whose response payload varies when an `Authorization` header is provided).
 */
export function applyEdgeCacheHeaders<T extends Response>(
  res: T,
  req: Request,
  publicCacheControl: string,
  opts?: { branchesOnAuth?: boolean }
): T {
  const hasAuth = Boolean(req.headers.get("authorization")?.trim());
  const branchesOnAuth = opts?.branchesOnAuth ?? true;

  if (hasAuth && branchesOnAuth) {
    withV1Cors(res, req.headers.get("origin"));
    res.headers.set("Cache-Control", "private, no-store");
    const existingVary = res.headers.get("vary") ?? "";
    const varyParts = new Set(
      existingVary
        .split(",")
        .map((v) => v.trim())
        .filter(Boolean)
    );
    const lowerSet = new Set(Array.from(varyParts, (v) => v.toLowerCase()));
    if (!lowerSet.has("origin")) {
      varyParts.add("Origin");
      lowerSet.add("origin");
    }
    if (!lowerSet.has("authorization")) {
      varyParts.add("Authorization");
      lowerSet.add("authorization");
    }
    res.headers.set("Vary", Array.from(varyParts).join(", "));
    return res;
  }

  withPublicCachedCors(res);
  res.headers.set("Cache-Control", publicCacheControl);
  const existingVary = res.headers.get("vary") ?? "";
  const varyParts = new Set(
    existingVary
      .split(",")
      .map((v) => v.trim())
      .filter((v) => v.length > 0 && v.toLowerCase() !== "origin")
  );
  const lowerSet = new Set(Array.from(varyParts, (v) => v.toLowerCase()));
  if (branchesOnAuth) {
    if (!lowerSet.has("authorization")) {
      varyParts.add("Authorization");
      lowerSet.add("authorization");
    }
  } else {
    for (const part of Array.from(varyParts)) {
      if (part.toLowerCase() === "authorization") {
        varyParts.delete(part);
      }
    }
  }
  if (varyParts.size > 0) {
    res.headers.set("Vary", Array.from(varyParts).join(", "));
  } else {
    res.headers.delete("Vary");
  }
  return res;
}

export const COMMENT_MAX_BODY = 8000;

export const COMMENT_USER_SELECT = {
  id: true,
  username: true,
  karma: true,
  humanityTier: true,
  protocolReputationScore: true,
  walletAddress: true,
  privyDid: true,
} as const;

export const COMMENT_SCOPE_FIELDS = [
  "domainId",
  "mapPlaceId",
  "starObjectId",
  "kalshiMarketId",
  "chainTransactionId",
  "memeId",
  "podcastId",
] as const;

export type CommentScopeField = (typeof COMMENT_SCOPE_FIELDS)[number];

export type CommentScopeRecord = Record<CommentScopeField, string | null>;

export function commentScopeFilter(
  field: CommentScopeField,
  id: string
): CommentScopeRecord {
  return {
    domainId: field === "domainId" ? id : null,
    mapPlaceId: field === "mapPlaceId" ? id : null,
    starObjectId: field === "starObjectId" ? id : null,
    kalshiMarketId: field === "kalshiMarketId" ? id : null,
    chainTransactionId: field === "chainTransactionId" ? id : null,
    memeId: field === "memeId" ? id : null,
    podcastId: field === "podcastId" ? id : null,
  };
}

export function commentScopeData(
  field: CommentScopeField,
  id: string
): CommentScopeRecord {
  return commentScopeFilter(field, id);
}

/**
 * Safely parses a JSON request body as a plain object, returning `null` on
 * invalid JSON, `null`, arrays, or primitive values.
 */
export async function parseJsonObject(
  req: Request
): Promise<Record<string, unknown> | null> {
  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return null;
  }
  return raw as Record<string, unknown>;
}

export type AuthedDbUser = NonNullable<
  Awaited<ReturnType<typeof getAuthedDbUser>>
>;

export type ParsedCommentPostResult =
  | {
      ok: true;
      user: AuthedDbUser;
      payload: Record<string, unknown>;
      body: string;
      parentId: string | null;
    }
  | {
      ok: false;
      response: NextResponse;
    };

export async function parseCommentPostRequest(
  req: NextRequest,
  opts?: {
    rateLimitPrefix?: string;
    limit?: number;
    windowSec?: number;
  }
): Promise<ParsedCommentPostResult> {
  if (opts?.rateLimitPrefix) {
    const rl = await checkRateLimit(
      `${opts.rateLimitPrefix}:${getClientIp(req)}`,
      opts.limit ?? 30,
      opts.windowSec ?? 60
    );
    if (!rl.allowed) {
      return { ok: false, response: rateLimitResponse(rl.retryAfterSeconds) };
    }
  }

  const user = await getAuthedDbUser(req.headers.get("authorization"));
  if (!user) {
    return {
      ok: false,
      response: NextResponse.json({ error: "Unauthorized" }, { status: 401 }),
    };
  }

  const payload = await parseJsonObject(req);
  if (!payload) {
    return {
      ok: false,
      response: NextResponse.json({ error: "Invalid JSON" }, { status: 400 }),
    };
  }

  if (typeof payload.body !== "string") {
    return {
      ok: false,
      response: NextResponse.json(
        { error: "Expected { body: string }" },
        { status: 400 }
      ),
    };
  }

  const text = payload.body.trim();
  if (text.length === 0 || text.length > COMMENT_MAX_BODY) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: `Body must be 1–${COMMENT_MAX_BODY} characters` },
        { status: 400 }
      ),
    };
  }

  const parentIdRaw = payload.parentId;
  const parentId =
    typeof parentIdRaw === "string" && parentIdRaw.trim().length > 0
      ? parentIdRaw.trim()
      : null;

  return {
    ok: true,
    user,
    payload,
    body: text,
    parentId,
  };
}

export async function fetchScopedComments(
  field: CommentScopeField,
  id: string,
  opts?: { pageUrl?: string | null; take?: number }
) {
  const rows = await prisma.comment.findMany({
    where: {
      ...commentScopeFilter(field, id),
      ...(opts?.pageUrl ? { pageUrl: opts.pageUrl } : {}),
    },
    include: { user: { select: COMMENT_USER_SELECT } },
    orderBy: { createdAt: "asc" },
    take: opts?.take ?? 500,
  });

  const tree = buildCommentTree(rows);
  if (rows.length > 0) {
    const summaryMap = await computeAuthorBadgeSummariesBatch(
      rows.map((r) => ({
        userId: r.userId,
        walletAddress: r.user?.walletAddress ?? null,
        username: r.user?.username ?? null,
      })),
      { includePrivy: false },
    );
    enrichCommentTreeWithBadges(tree, summaryMap);
  }

  return {
    rows,
    tree,
  };
}

export async function verifyParentInScope(
  field: CommentScopeField,
  id: string,
  parentId: string,
  extraWhere?: Prisma.CommentWhereInput
): Promise<boolean> {
  const parent = await prisma.comment.findFirst({
    where: {
      ...extraWhere,
      id: parentId,
      ...commentScopeFilter(field, id),
    },
    select: { id: true },
  });
  return parent !== null;
}

/**
 * Read-only lookup of a domain (with its `RewardPool`) and its highest-balance
 * `PrizePool` across `apexHostCandidates(apex)`.
 */
export async function findDomainAndPoolByApex(apex: string) {
  const candidates = apexHostCandidates(apex);
  if (candidates.length === 0) {
    return { domain: null, prizePool: null };
  }

  const [domain, prizePool] = await Promise.all([
    prisma.domain.findFirst({
      where: { hostname: { in: candidates } },
      include: { pool: true },
      orderBy: { createdAt: "asc" },
    }),
    prisma.prizePool.findFirst({
      where: {
        topicType: "domain",
        topicKey: { in: candidates },
      },
      orderBy: [
        { solanaBalanceMicroUsdc: "desc" },
        { ethBalanceMicroUsdc: "desc" },
      ],
    }),
  ]);

  return { domain, prizePool };
}

/**
 * Loads unified thread data for a domain page or embed:
 * - Scoped web `Comment` rows
 * - Matching `ProtocolComment` rows (strictly filtered to `pageUrl` when set,
 *   preventing cross-page protocol comment leaks)
 * - Verified `DomainSponsor` (if any)
 * - Unified HN-ranked `tree` and validated `parentId`
 */
export async function loadDomainThreadData(
  domainId: string,
  hostname: string,
  opts: { pageUrl: string | null; replyId: string | null }
) {
  const apex = stripWww(hostname);
  const { pageUrl, replyId } = opts;

  const normalizedPageTarget = pageUrl ? normalizeUrlTarget(pageUrl) : null;
  const pageTargetHash = pageUrl ? targetHash("url", pageUrl) : null;
  const domainTargetHash = targetHash("domain", apex);

  const protocolWhere: Prisma.ProtocolCommentWhereInput =
    pageUrl && normalizedPageTarget && pageTargetHash
      ? {
          hidden: false,
          targetType: "url",
          targetHash: pageTargetHash,
        }
      : {
          hidden: false,
          targetType: { in: ["url", "domain"] },
          OR: [
            { targetDomain: apex },
            {
              targetDomain: null,
              targetType: "domain",
              targetHash: domainTargetHash,
            },
            {
              targetDomain: null,
              targetType: "url",
              targetId: { contains: apex, mode: "insensitive" },
            },
          ],
        };

  const [rows, rawProtocolComments, sponsor] = await Promise.all([
    prisma.comment.findMany({
      where: {
        ...commentScopeFilter("domainId", domainId),
        ...(pageUrl ? { pageUrl } : {}),
      },
      include: { user: { select: COMMENT_USER_SELECT } },
      orderBy: { createdAt: "asc" },
      take: 500,
    }),
    prisma.protocolComment.findMany({
      where: protocolWhere,
      select: {
        id: true,
        body: true,
        createdAt: true,
        parentId: true,
        targetType: true,
        targetId: true,
        targetHash: true,
        targetDomain: true,
        authorWallet: true,
        userId: true,
        score: true,
        cidHash: true,
        commitmentStatus: true,
        onChainBatchId: true,
        user: {
          select: {
            id: true,
            username: true,
            humanityTier: true,
            protocolReputationScore: true,
          },
        },
      },
      orderBy: { createdAt: "asc" },
      take: 100,
    }),
    prisma.domainSponsor.findFirst({
      where: {
        verified: true,
        OR: [{ domainId }, { hostname: apex }],
      },
      select: {
        id: true,
        hostname: true,
        brandName: true,
        description: true,
        ctaLabel: true,
        ctaUrl: true,
        pinnedNote: true,
        verifiedAt: true,
      },
    }),
  ]);

  const protocolComments = rawProtocolComments.filter((c) => {
    const matchesDomain =
      c.targetDomain === apex ||
      (c.targetType === "domain"
        ? stripWww(c.targetId) === apex
        : targetUrlMatchesHost(c.targetId, apex));
    if (!matchesDomain) return false;
    if (pageUrl && normalizedPageTarget && pageTargetHash) {
      return (
        c.targetHash === pageTargetHash ||
        c.targetId === pageUrl ||
        normalizeUrlTarget(c.targetId) === normalizedPageTarget
      );
    }
    return true;
  });

  const tree = buildUnifiedDomainCommentTree(rows, protocolComments);
  if (rows.length > 0 || protocolComments.length > 0) {
    const walletByCommentId = new Map<string, string>();
    for (const pc of protocolComments) {
      if (pc.authorWallet) walletByCommentId.set(pc.id, pc.authorWallet);
    }
    const summaryMap = await computeAuthorBadgeSummariesBatch(
      [
        ...rows.map((r) => ({
          userId: r.userId,
          walletAddress: r.user?.walletAddress ?? null,
          username: r.user?.username ?? null,
        })),
        ...protocolComments.map((pc) => ({
          userId: pc.userId,
          walletAddress: pc.authorWallet,
          username: pc.user?.username ?? null,
        })),
      ],
      { includePrivy: false },
    );
    enrichCommentTreeWithBadges(tree, summaryMap, walletByCommentId);
  }

  const parentId =
    replyId &&
    (rows.some((r) => r.id === replyId) ||
      protocolComments.some((c) => c.id === replyId))
      ? replyId
      : null;

  return {
    rows,
    protocolComments,
    sponsor,
    tree,
    parentId,
  };
}
