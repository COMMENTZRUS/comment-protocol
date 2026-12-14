import { NextRequest, NextResponse } from "next/server";
import { v1CorsPreflight, withV1Cors } from "@/lib/protocol/cors";
import type { CommentNode } from "@/lib/comments";
import { cleanHostParam } from "@/lib/hostname";
import { fetchScopedComments, findDomainAndPoolByApex } from "@/lib/api-helpers";

export const dynamic = "force-dynamic";

export async function OPTIONS(req: NextRequest) {
  return v1CorsPreflight(req);
}

/**
 * Read-only domain & prize-pool summary for browser extensions.
 * Never calls `ensurePrizePool` (so browsing random sites never creates $0 DB rows).
 */
export async function GET(
  req: NextRequest,
  context: { params: Promise<{ hostname: string }> }
) {
  const origin = req.headers.get("origin");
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

  const { domain, prizePool: pool } = await findDomainAndPoolByApex(apex);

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

  const canonicalHost = domain?.hostname ?? pool?.topicKey ?? apex;

  return withV1Cors(
    NextResponse.json({
      hostname: canonicalHost,
      apex,
      exists: Boolean(domain),
      threadUrl: domain
        ? `https://www.commentprotocol.com/thread/${encodeURIComponent(domain.hostname)}`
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
      domainComments,
    }),
    origin
  );
}
