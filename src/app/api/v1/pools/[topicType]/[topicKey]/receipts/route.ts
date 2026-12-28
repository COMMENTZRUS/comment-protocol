import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { v1CorsHeaders, v1CorsPreflight, withV1Cors } from "@/lib/protocol/cors";
import {
  PRIVATE_TOPNEWS_BOARDS,
  resolveTopNewsBoardInfo,
} from "@/lib/protocol/category";
import { isValidTopicType, normalizeTopicKey } from "@/lib/prize-pools/config";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";

export async function OPTIONS(req: NextRequest) {
  return v1CorsPreflight(req);
}

/**
 * Public, read-only list of daily Top-30 tally receipts (IPFS CID + Solana Memo tx + dailyVoteRoot)
 * for any prize pool so auditors, L2 apps, and Option 2A ZK provers can independently verify payouts.
 */
export async function GET(
  req: NextRequest,
  context: { params: Promise<{ topicType: string; topicKey: string }> },
) {
  const origin = req.headers.get("origin");
  const rl = await checkRateLimit(`v1:pools:receipts:${getClientIp(req)}`, 60, 60);
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds, v1CorsHeaders(origin));
  }

  const { topicType: rawType, topicKey: rawKey } = await context.params;
  let topicType = "";
  let decodedKey = "";
  try {
    topicType = decodeURIComponent(rawType).trim().toLowerCase();
    decodedKey = decodeURIComponent(rawKey).trim();
  } catch {
    return withV1Cors(
      NextResponse.json({ error: "Malformed URL encoding in pool identifier" }, { status: 400 }),
      origin,
    );
  }

  if (!isValidTopicType(topicType) || !decodedKey || decodedKey.length > 256) {
    return withV1Cors(
      NextResponse.json({ error: "Invalid pool identifier" }, { status: 400 }),
      origin,
    );
  }

  const topicKey = normalizeTopicKey(topicType, decodedKey);
  // M-V4-26: Block PRIVATE_TOPNEWS_BOARDS from public receipts endpoint
  if (topicType === "board" && topicKey.startsWith("topnews:")) {
    const rawSlug = topicKey.slice("topnews:".length).toLowerCase();
    const boardInfo = resolveTopNewsBoardInfo(rawSlug);
    if (
      PRIVATE_TOPNEWS_BOARDS.has(rawSlug) ||
      (boardInfo && PRIVATE_TOPNEWS_BOARDS.has(boardInfo.slug))
    ) {
      return withV1Cors(
        NextResponse.json({ error: "Prize pool not found" }, { status: 404 }),
        origin,
      );
    }
  }

  const pool = await prisma.prizePool.findUnique({
    where: { topicType_topicKey: { topicType, topicKey } },
    select: {
      id: true,
      topicType: true,
      topicKey: true,
      label: true,
      solanaSplitterPda: true,
      distributions: {
        orderBy: { createdAt: "desc" },
        take: 30,
        select: {
          id: true,
          epochDate: true,
          poolBalanceMicroUsdc: true,
          distributedMicroUsdc: true,
          recipientCount: true,
          solanaTxSig: true,
          ethTxHash: true,
          dailyVoteRoot: true,
          tallyReceiptCid: true,
          tallyTxSignature: true,
          createdAt: true,
        },
      },
    },
  });

  if (!pool) {
    return withV1Cors(
      NextResponse.json({ error: "Prize pool not found" }, { status: 404 }),
      origin,
    );
  }

  const res = NextResponse.json({
    pool: {
      id: pool.id,
      topicType: pool.topicType,
      topicKey: pool.topicKey,
      label: pool.label,
      solanaSplitterPda: pool.solanaSplitterPda,
    },
    receipts: pool.distributions.map((d) => ({
      id: d.id,
      epochDate: d.epochDate,
      poolBalanceMicroUsdc: d.poolBalanceMicroUsdc.toString(),
      distributedMicroUsdc: d.distributedMicroUsdc.toString(),
      recipientCount: d.recipientCount,
      solanaSplitterTx: d.solanaTxSig,
      ethSplitterTx: d.ethTxHash,
      dailyVoteRoot: d.dailyVoteRoot,
      tallyReceiptCid: d.tallyReceiptCid,
      tallyTxSignature: d.tallyTxSignature,
      createdAt: d.createdAt.toISOString(),
    })),
  });
  // C-V4-12: Daily receipts are immutable historical records — cache aggressively at edge
  res.headers.set("Cache-Control", "public, s-maxage=3600, stale-while-revalidate=86400");
  return withV1Cors(res, origin);
}
