import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getAuthedDbUser } from "@/lib/auth-user";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";
import { v1CorsHeaders, withV1Cors } from "@/lib/protocol/cors";
import {
  DEFAULT_DAILY_DISTRIBUTION_BPS,
  DEFAULT_TOP_N,
  deriveSolanaPoolAddresses,
  ETH_PRIZE_CHAIN_ID,
  ETH_USDC_ADDRESS,
  getEthPrizeTreasuryAddress,
  getSolanaPrizeTreasuryAddress,
  isValidTopicType,
  parseTopicKey,
  sanitizePoolLabel,
  SOLANA_USDC_MINT,
} from "@/lib/prize-pools/config";
import {
  computeTopNPoolSplit,
  getTopCommentersForPool,
} from "@/lib/prize-pools/ranking";

export const dynamic = "force-dynamic";

export async function OPTIONS(req: NextRequest) {
  return new NextResponse(null, {
    status: 204,
    headers: v1CorsHeaders(req.headers.get("origin")),
  });
}

/**
 * Strictly READ-ONLY pool detail endpoint.
 * NEVER creates or mutates PrizePool rows on GET: when no pool exists in DB yet,
 * returns a virtual zero-balance pool object matching the exact PrizePoolPanel schema.
 */
export async function GET(
  req: NextRequest,
  context: { params: Promise<{ topicType: string; topicKey: string }> }
) {
  const origin = req.headers.get("origin");
  const rl = await checkRateLimit(`pools:detail:${getClientIp(req)}`, 60, 60);
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds, v1CorsHeaders(origin));
  }

  const { topicType: rawType, topicKey: rawKey } = await context.params;
  let topicType: string;
  let decodedKey: string;
  try {
    topicType = decodeURIComponent(rawType).trim().toLowerCase();
    decodedKey = decodeURIComponent(rawKey).trim();
  } catch {
    return withV1Cors(
      NextResponse.json(
        { error: "Invalid URL encoding in topic parameters." },
        { status: 400 }
      ),
      origin
    );
  }

  if (!isValidTopicType(topicType)) {
    return withV1Cors(
      NextResponse.json({ error: "Unsupported topicType." }, { status: 400 }),
      origin
    );
  }

  const topicKey = parseTopicKey(topicType, decodedKey);
  if (!topicKey) {
    return withV1Cors(
      NextResponse.json({ error: "Invalid topicKey." }, { status: 400 }),
      origin
    );
  }

  const { searchParams } = new URL(req.url);
  const requestedLabel = sanitizePoolLabel(searchParams.get("label"), topicKey);

  // Strictly read-only lookup (never calls ensurePrizePool!)
  const existingPool = await prisma.prizePool.findUnique({
    where: { topicType_topicKey: { topicType, topicKey } },
  });

  const derivedSol = deriveSolanaPoolAddresses(topicType, topicKey);
  const dailyDistributionBps =
    existingPool?.dailyDistributionBps ?? DEFAULT_DAILY_DISTRIBUTION_BPS;
  const topN = existingPool?.topN ?? DEFAULT_TOP_N;
  const solanaBalance = existingPool?.solanaBalanceMicroUsdc ?? BigInt(0);
  const ethBalance = existingPool?.ethBalanceMicroUsdc ?? BigInt(0);
  const totalBalance = solanaBalance + ethBalance;
  const dailyPayout =
    (totalBalance * BigInt(dailyDistributionBps)) / BigInt(10000);

  const [ranked, recentDonations, recentDistributions] = await Promise.all([
    getTopCommentersForPool(topicType, topicKey, topN),
    existingPool
      ? prisma.prizePoolDonation.findMany({
          where: { poolId: existingPool.id },
          orderBy: { createdAt: "desc" },
          take: 15,
          include: {
            user: { select: { username: true } },
          },
        })
      : Promise.resolve([]),
    existingPool
      ? prisma.prizePoolDistribution.findMany({
          where: { poolId: existingPool.id },
          orderBy: { createdAt: "desc" },
          take: 10,
        })
      : Promise.resolve([]),
  ]);

  const projected = computeTopNPoolSplit(ranked, dailyPayout, topN);
  const projectedByUser = new Map(
    projected.map((p) => [p.userId, p.amountMicroUsdc.toString()])
  );

  const solanaDepositOwner =
    existingPool?.solanaReserveAddress ||
    derivedSol.reserveAuthorityPda ||
    getSolanaPrizeTreasuryAddress();
  const ethDepositAddress =
    existingPool?.ethVaultAddress || getEthPrizeTreasuryAddress();

  let me: {
    userId: string;
    walletAddress: string | null;
    ethWalletAddress: string | null;
    preferredPayoutChain: string;
    poolAccruedMicroUsdc: string;
    poolPendingClaimMicroUsdc: string;
    poolOnchainClaimableMicroUsdc: string;
    poolClaimedMicroUsdc: string;
    globalAccruedMicroUsdc: string;
    globalOnchainClaimableMicroUsdc: string;
    myRank: number | null;
  } | null = null;

  const authHeader = req.headers.get("authorization");
  if (authHeader) {
    const user = await getAuthedDbUser(authHeader).catch(() => null);
    if (user) {
      const [poolEarnings, globalRows] = await Promise.all([
        existingPool
          ? prisma.prizePoolEarning.findMany({
              where: { userId: user.id, poolId: existingPool.id },
              select: { status: true, amountMicroUsdc: true },
            })
          : Promise.resolve([]),
        prisma.prizePoolEarning.findMany({
          where: {
            userId: user.id,
            status: { in: ["accrued", "onchain_claimable"] },
          },
          select: { status: true, amountMicroUsdc: true },
        }),
      ]);

      let poolAccrued = BigInt(0);
      let poolPendingClaim = BigInt(0);
      let poolOnchainClaimable = BigInt(0);
      let poolClaimed = BigInt(0);
      for (const e of poolEarnings) {
        if (e.status === "accrued") {
          poolAccrued += e.amountMicroUsdc;
        } else if (e.status === "claiming" || e.status === "broadcast") {
          poolPendingClaim += e.amountMicroUsdc;
        } else if (e.status === "onchain_claimable") {
          poolOnchainClaimable += e.amountMicroUsdc;
        } else if (e.status === "claimed") {
          poolClaimed += e.amountMicroUsdc;
        }
      }

      let globalAccrued = BigInt(0);
      let globalOnchainClaimable = BigInt(0);
      for (const r of globalRows) {
        if (r.status === "accrued") globalAccrued += r.amountMicroUsdc;
        else if (r.status === "onchain_claimable") {
          globalOnchainClaimable += r.amountMicroUsdc;
        }
      }

      const myEntry = ranked.find((r) => r.userId === user.id);

      me = {
        userId: user.id,
        walletAddress: user.walletAddress,
        ethWalletAddress: user.ethWalletAddress,
        preferredPayoutChain: user.preferredPayoutChain,
        poolAccruedMicroUsdc: poolAccrued.toString(),
        poolPendingClaimMicroUsdc: poolPendingClaim.toString(),
        poolOnchainClaimableMicroUsdc: poolOnchainClaimable.toString(),
        poolClaimedMicroUsdc: poolClaimed.toString(),
        globalAccruedMicroUsdc: globalAccrued.toString(),
        globalOnchainClaimableMicroUsdc: globalOnchainClaimable.toString(),
        myRank: myEntry?.rank ?? null,
      };
    }
  }

  return withV1Cors(
    NextResponse.json({
      pool: {
        id: existingPool?.id ?? `virtual:${topicType}:${topicKey}`,
        exists: Boolean(existingPool),
        topicType,
        topicKey,
        label: existingPool?.label || requestedLabel,
        dailyDistributionBps,
        topN,
        solanaBalanceMicroUsdc: solanaBalance.toString(),
        ethBalanceMicroUsdc: ethBalance.toString(),
        totalBalanceMicroUsdc: totalBalance.toString(),
        dailyPayoutMicroUsdc: dailyPayout.toString(),
        totalDonatedMicroUsdc: (
          existingPool?.totalDonatedMicroUsdc ?? BigInt(0)
        ).toString(),
        totalDistributedMicroUsdc: (
          existingPool?.totalDistributedMicroUsdc ?? BigInt(0)
        ).toString(),
        lastDistributedAt: existingPool?.lastDistributedAt?.toISOString() ?? null,
        solanaSplitterPda:
          existingPool?.solanaSplitterPda ?? derivedSol.splitterPda,
        solanaDepositOwner,
        solanaDepositAta: derivedSol.reserveUsdcAta,
        solanaUsdcMint: SOLANA_USDC_MINT,
        ethSplitterAddress: existingPool?.ethSplitterAddress ?? null,
        ethDepositAddress,
        ethUsdcAddress: ETH_USDC_ADDRESS,
        ethChainId: ETH_PRIZE_CHAIN_ID,
      },
      leaderboard: ranked.map((r) => ({
        rank: r.rank,
        userId: r.userId,
        username: r.username,
        score: r.score,
        commentCount: r.commentCount,
        shareBps: r.shareBps,
        preferredPayoutChain: r.preferredPayoutChain,
        hasSolanaWallet: Boolean(r.walletAddress),
        hasEthWallet: Boolean(r.ethWalletAddress),
        projectedDailyMicroUsdc: projectedByUser.get(r.userId) ?? "0",
      })),
      recentDonations: recentDonations.map((d) => ({
        id: d.id,
        chain: d.chain,
        donorAddress: d.donorAddress,
        donorUsername: d.user?.username ?? null,
        amountMicroUsdc: d.amountMicroUsdc.toString(),
        txHash: d.txHash,
        verifiedOnChain: d.verifiedOnChain,
        createdAt: d.createdAt.toISOString(),
      })),
      recentDistributions: recentDistributions.map((dist) => ({
        id: dist.id,
        epochDate: dist.epochDate,
        poolBalanceMicroUsdc: dist.poolBalanceMicroUsdc.toString(),
        distributedMicroUsdc: dist.distributedMicroUsdc.toString(),
        solanaDripMicroUsdc: dist.solanaDripMicroUsdc.toString(),
        ethDripMicroUsdc: dist.ethDripMicroUsdc.toString(),
        recipientCount: dist.recipientCount,
        createdAt: dist.createdAt.toISOString(),
      })),
      me,
    }),
    origin
  );
}
