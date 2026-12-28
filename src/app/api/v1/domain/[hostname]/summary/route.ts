import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { v1CorsHeaders, v1CorsPreflight, withV1Cors } from "@/lib/protocol/cors";
import { normalizeTargetId, targetHash } from "@/lib/protocol/target";
import type { CommentNode } from "@/lib/comments";
import { cleanHostParam } from "@/lib/hostname";
import { normalizePageUrl } from "@/lib/page-url";
import {
  applyEdgeCacheHeaders,
  fetchScopedComments,
  findDomainAndPoolByApex,
} from "@/lib/api-helpers";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";

export async function OPTIONS(req: NextRequest) {
  return v1CorsPreflight(req);
}

/**
 * Read-only domain & prize-pool summary (including optional per-page pool when
 * `?url=<pageUrl>` is supplied) for browser extensions.
 * Never calls `ensurePrizePool` (so browsing random sites never creates $0 DB rows).
 */
export async function GET(
  req: NextRequest,
  context: { params: Promise<{ hostname: string }> }
) {
  const origin = req.headers.get("origin");
  const rl = await checkRateLimit(`v1:domain:summary:${getClientIp(req)}`, 120, 60);
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds, v1CorsHeaders(origin));
  }
  let rawHost = "";
  try {
    rawHost = (await context.params).hostname;
  } catch {
    return withV1Cors(NextResponse.json({ error: "Invalid hostname" }, { status: 400 }), origin);
  }

  const apex = cleanHostParam(rawHost);
  if (!apex) {
    return withV1Cors(NextResponse.json({ error: "Invalid hostname" }, { status: 400 }), origin);
  }

  const rawPageUrl = req.nextUrl.searchParams.get("url");
  const validPageUrl = normalizePageUrl(rawPageUrl);
  const canonicalPageUrl = validPageUrl ? normalizeTargetId("url", validPageUrl) : null;
  const pageTopicKey = canonicalPageUrl ? targetHash("url", canonicalPageUrl) : null;

  const [{ domain, prizePool: pool }, pagePoolRow] = await Promise.all([
    findDomainAndPoolByApex(apex),
    pageTopicKey
      ? prisma.prizePool.findUnique({
          where: {
            topicType_topicKey: {
              topicType: "topic",
              topicKey: pageTopicKey,
            },
          },
        })
      : Promise.resolve(null),
  ]);

  let domainComments: CommentNode[] = [];
  if (domain) {
    const { tree } = await fetchScopedComments("domainId", domain.id, { take: 80 });
    domainComments = tree;
  }

  const totalBalance = pool
    ? pool.solanaBalanceMicroUsdc + pool.ethBalanceMicroUsdc
    : BigInt(0);
  const dailyPayout = pool
    ? (totalBalance * BigInt(pool.dailyDistributionBps)) / BigInt(10000)
    : BigInt(0);

  const pageTotalBalance = pagePoolRow
    ? pagePoolRow.solanaBalanceMicroUsdc + pagePoolRow.ethBalanceMicroUsdc
    : BigInt(0);
  const pageDailyPayout = pagePoolRow
    ? (pageTotalBalance * BigInt(pagePoolRow.dailyDistributionBps)) / BigInt(10000)
    : BigInt(0);

  const canonicalHost = domain?.hostname ?? pool?.topicKey ?? apex;
  const threadUrl = domain
    ? `https://www.commentprotocol.com/thread/${encodeURIComponent(domain.hostname)}`
    : null;

  const res = withV1Cors(
    NextResponse.json({
      hostname: canonicalHost,
      apex,
      exists: Boolean(domain),
      threadUrl,
      domainPoolUrl: threadUrl
        ? `${threadUrl}?donate=1`
        : `https://www.commentprotocol.com/pools?scope=domain&domain=${encodeURIComponent(canonicalHost)}&donate=1`,
      pagePoolUrl: canonicalPageUrl
        ? `https://www.commentprotocol.com/pools?scope=page&url=${encodeURIComponent(canonicalPageUrl)}&donate=1`
        : null,
      domainCommentCount: domain
        ? Math.max(domain.pool?.commentCount ?? 0, domainComments.length)
        : 0,
      pool:
        pool && totalBalance > BigInt(0)
          ? {
              id: pool.id,
              topicKey: pool.topicKey,
              totalBalanceMicroUsdc: totalBalance.toString(),
              dailyPayoutMicroUsdc: dailyPayout.toString(),
              dailyDistributionBps: pool.dailyDistributionBps,
              topN: pool.topN,
              solanaSplitterPda: pool.solanaSplitterPda,
            }
          : null,
      pagePool:
        pagePoolRow && pageTotalBalance > BigInt(0)
          ? {
              id: pagePoolRow.id,
              topicKey: pagePoolRow.topicKey,
              label: pagePoolRow.label,
              totalBalanceMicroUsdc: pageTotalBalance.toString(),
              dailyPayoutMicroUsdc: pageDailyPayout.toString(),
              dailyDistributionBps: pagePoolRow.dailyDistributionBps,
              topN: pagePoolRow.topN,
              solanaSplitterPda: pagePoolRow.solanaSplitterPda,
            }
          : null,
      domainComments,
    }),
    origin
  );
  return applyEdgeCacheHeaders(
    res,
    req,
    "public, s-maxage=30, stale-while-revalidate=300"
  );
}
