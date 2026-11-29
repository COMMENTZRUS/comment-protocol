import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { v1CorsHeaders, withV1Cors } from "@/lib/protocol/cors";
import { buildCommentTree } from "@/lib/comments";

export const dynamic = "force-dynamic";

export async function OPTIONS(req: NextRequest) {
  return new NextResponse(null, {
    status: 204,
    headers: v1CorsHeaders(req.headers.get("origin")),
  });
}

function cleanHostParam(raw: string): string | null {
  const cleaned = decodeURIComponent(raw)
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .split("/")[0]
    .split(":")[0]
    .replace(/^www\./, "");
  if (!cleaned || !cleaned.includes(".") || cleaned.length > 253) return null;
  if (!/^[a-z0-9.-]+$/.test(cleaned)) return null;
  return cleaned;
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

  let apex: string | null = null;
  try {
    apex = cleanHostParam(rawHost);
  } catch {
    apex = null;
  }
  if (!apex) {
    return withV1Cors(NextResponse.json({ error: "Invalid hostname" }, { status: 400 }), origin);
  }

  const candidates = [apex, `www.${apex}`];

  const [domain, pool] = await Promise.all([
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
      orderBy: [{ solanaBalanceMicroUsdc: "desc" }, { ethBalanceMicroUsdc: "desc" }],
    }),
  ]);

  let domainComments: ReturnType<typeof buildCommentTree> = [];
  if (domain) {
    const rows = await prisma.comment.findMany({
      where: {
        domainId: domain.id,
        mapPlaceId: null,
        starObjectId: null,
        kalshiMarketId: null,
        chainTransactionId: null,
      },
      include: { user: true },
      orderBy: { createdAt: "asc" },
      take: 80,
    });
    domainComments = buildCommentTree(rows);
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
