import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getAuthedDbUser } from "@/lib/auth-user";
import { v1CorsPreflight, withV1Cors } from "@/lib/protocol/cors";
import {
  deriveSolanaPoolAddresses,
  ETH_PRIZE_CHAIN_ID,
  ETH_USDC_ADDRESS,
  getCurrentDailyWindow,
  getEthFeeAddress,
  getEthPrizeTreasuryAddress,
  getSolanaFeeAddress,
  getSolanaPrizeTreasuryAddress,
  getSolanaSplitterProgramId,
  isValidTopicType,
  MIN_POOL_DISTRIBUTION_MICRO_USDC,
  normalizeTopicKey,
  PRIZE_POOL_FEE_BPS,
  PRIZE_POOL_SHARE_BPS,
  SOLANA_USDC_MINT,
} from "@/lib/prize-pools/config";
import {
  computeTopNPoolSplit,
  getTopCommentersForPool,
} from "@/lib/prize-pools/ranking";
import { ensurePrizePool } from "@/lib/prize-pools/service";

export const dynamic = "force-dynamic";

export async function OPTIONS(req: NextRequest) {
  return v1CorsPreflight(req);
}

export async function GET(
  req: Request,
  context: { params: Promise<{ topicType: string; topicKey: string }> }
) {
  const origin = req.headers.get("origin");
  const { topicType: rawType, topicKey: rawKey } = await context.params;
  const topicType = decodeURIComponent(rawType).trim().toLowerCase();
  const decodedKey = decodeURIComponent(rawKey).trim();

  if (!isValidTopicType(topicType)) {
    return withV1Cors(
      NextResponse.json({ error: "Unsupported topicType." }, { status: 400 }),
      origin
    );
  }
  if (!decodedKey || decodedKey.length > 256) {
    return withV1Cors(
      NextResponse.json({ error: "Invalid topicKey." }, { status: 400 }),
      origin
    );
  }

  const { searchParams } = new URL(req.url);
  const label = searchParams.get("label")?.trim() || undefined;
  const topicKey = normalizeTopicKey(topicType, decodedKey);

  const pool = await ensurePrizePool(topicType, topicKey, label);
  const totalBalance = pool.solanaBalanceMicroUsdc + pool.ethBalanceMicroUsdc;
  const dailyPayout = (totalBalance * BigInt(pool.dailyDistributionBps)) / BigInt(10000);

  const todayWindow = getCurrentDailyWindow();
  const [
    ranked,
    recentDonations,
    recentDistributions,
    allTimeCollectorGroups,
    totalClaimedAgg,
  ] = await Promise.all([
    getTopCommentersForPool(topicType, topicKey, pool.topN, {
      since: todayWindow.since,
      until: todayWindow.until,
    }),
    prisma.prizePoolDonation.findMany({
      where: { poolId: pool.id },
      orderBy: { createdAt: "desc" },
      take: 15,
      include: {
        user: { select: { username: true } },
      },
    }),
    prisma.prizePoolDistribution.findMany({
      where: { poolId: pool.id },
      orderBy: { createdAt: "desc" },
      take: 10,
    }),
    prisma.prizePoolEarning.groupBy({
      by: ["userId"],
      where: { poolId: pool.id, status: "claimed" },
      _sum: { amountMicroUsdc: true },
      _count: { _all: true },
      _max: { claimedAt: true },
      orderBy: [{ _sum: { amountMicroUsdc: "desc" } }],
      take: pool.topN,
    }),
    prisma.prizePoolEarning.aggregate({
      where: { poolId: pool.id, status: "claimed" },
      _sum: { amountMicroUsdc: true },
    }),
  ]);

  const collectorUserIds = allTimeCollectorGroups.map((g) => g.userId);
  const collectorUsers =
    collectorUserIds.length > 0
      ? await prisma.user.findMany({
          where: { id: { in: collectorUserIds } },
          select: {
            id: true,
            username: true,
            preferredPayoutChain: true,
            walletAddress: true,
            ethWalletAddress: true,
          },
        })
      : [];
  const collectorUserById = new Map(collectorUsers.map((u) => [u.id, u]));

  const allTimeCollectors = allTimeCollectorGroups
    .filter((g) => (g._sum.amountMicroUsdc ?? BigInt(0)) > BigInt(0))
    .map((g, idx) => {
      const u = collectorUserById.get(g.userId);
      const chain = u?.preferredPayoutChain === "ethereum" ? "ethereum" : "solana";
      return {
        rank: idx + 1,
        userId: g.userId,
        username: u?.username ?? null,
        totalCollectedMicroUsdc: (g._sum.amountMicroUsdc ?? BigInt(0)).toString(),
        payoutCount: g._count._all,
        lastCollectedAt: g._max.claimedAt?.toISOString() ?? null,
        preferredPayoutChain: chain,
      };
    });

  const totalClaimedMicroUsdc = totalClaimedAgg._sum.amountMicroUsdc ?? BigInt(0);

  const projected = computeTopNPoolSplit(ranked, dailyPayout, pool.topN);
  const projectedByUser = new Map(
    projected.map((p) => [p.userId, p.amountMicroUsdc.toString()])
  );

  const derivedSol = deriveSolanaPoolAddresses(topicType, topicKey);
  const solanaDepositOwner = pool.solanaSplitterPda
    ? pool.solanaReserveAddress ||
      derivedSol.reserveAuthorityPda ||
      getSolanaPrizeTreasuryAddress()
    : getSolanaPrizeTreasuryAddress();
  const ethDepositAddress = pool.ethSplitterAddress
    ? pool.ethVaultAddress || getEthPrizeTreasuryAddress()
    : getEthPrizeTreasuryAddress();

  let me: {
    userId: string;
    walletAddress: string | null;
    ethWalletAddress: string | null;
    preferredPayoutChain: string;
    poolAccruedMicroUsdc: string;
    poolClaimedMicroUsdc: string;
    globalAccruedMicroUsdc: string;
    myRank: number | null;
  } | null = null;

  const authHeader = req.headers.get("authorization");
  if (authHeader) {
    const user = await getAuthedDbUser(authHeader).catch(() => null);
    if (user) {
      const [poolEarnings, globalAccruedRows] = await Promise.all([
        prisma.prizePoolEarning.findMany({
          where: { userId: user.id, poolId: pool.id },
          select: { status: true, amountMicroUsdc: true },
        }),
        prisma.prizePoolEarning.findMany({
          where: { userId: user.id, status: { in: ["accrued", "claiming"] } },
          select: { amountMicroUsdc: true },
        }),
      ]);

      let poolAccrued = BigInt(0);
      let poolClaimed = BigInt(0);
      for (const e of poolEarnings) {
        if (e.status === "accrued" || e.status === "claiming") {
          poolAccrued += e.amountMicroUsdc;
        } else if (e.status === "claimed") {
          poolClaimed += e.amountMicroUsdc;
        }
      }
      const globalAccrued = globalAccruedRows.reduce(
        (sum, r) => sum + r.amountMicroUsdc,
        BigInt(0)
      );
      const myEntry = ranked.find((r) => r.userId === user.id);

      me = {
        userId: user.id,
        walletAddress: user.walletAddress,
        ethWalletAddress: user.ethWalletAddress,
        preferredPayoutChain: user.preferredPayoutChain,
        poolAccruedMicroUsdc: poolAccrued.toString(),
        poolClaimedMicroUsdc: poolClaimed.toString(),
        globalAccruedMicroUsdc: globalAccrued.toString(),
        myRank: myEntry?.rank ?? null,
      };
    }
  }

  return withV1Cors(
    NextResponse.json({
      pool: {
        id: pool.id,
        topicType: pool.topicType,
        topicKey: pool.topicKey,
        label: pool.label || pool.topicKey,
        dailyDistributionBps: pool.dailyDistributionBps,
        topN: pool.topN,
        poolShareBps: PRIZE_POOL_SHARE_BPS,
        protocolFeeBps: PRIZE_POOL_FEE_BPS,
        minActivationMicroUsdc: MIN_POOL_DISTRIBUTION_MICRO_USDC.toString(),
        solanaBalanceMicroUsdc: pool.solanaBalanceMicroUsdc.toString(),
        ethBalanceMicroUsdc: pool.ethBalanceMicroUsdc.toString(),
        totalBalanceMicroUsdc: totalBalance.toString(),
        dailyPayoutMicroUsdc: dailyPayout.toString(),
        totalDonatedMicroUsdc: pool.totalDonatedMicroUsdc.toString(),
        totalDistributedMicroUsdc: pool.totalDistributedMicroUsdc.toString(),
        totalClaimedMicroUsdc: totalClaimedMicroUsdc.toString(),
        lastDistributedAt: pool.lastDistributedAt?.toISOString() ?? null,
        solanaSplitterProgramId: getSolanaSplitterProgramId(),
        solanaSplitterPda: pool.solanaSplitterPda,
        solanaDepositOwner,
        solanaDepositAta: derivedSol.reserveUsdcAta,
        solanaSplitterVaultAta: pool.solanaSplitterPda ? derivedSol.splitterUsdcAta : null,
        solanaReserveAddress: getSolanaPrizeTreasuryAddress(),
        solanaRevenueAddress: getSolanaFeeAddress(),
        solanaUsdcMint: SOLANA_USDC_MINT,
        ethSplitterAddress: pool.ethSplitterAddress,
        ethDepositAddress,
        ethReserveAddress: getEthPrizeTreasuryAddress(),
        ethRevenueAddress: getEthFeeAddress(),
        ethUsdcAddress: ETH_USDC_ADDRESS,
        ethChainId: ETH_PRIZE_CHAIN_ID,
      },
      epochDate: todayWindow.epochDate,
      leaderboard: ranked.map((r) => ({
        rank: r.rank,
        userId: r.userId,
        username: r.username,
        score: r.score,
        postCount: r.postCount ?? 0,
        commentCount: r.commentCount,
        og69Verified: Boolean(r.og69Verified),
        reputationUsdc: r.reputationUsdc ?? 0,
        shareBps: r.shareBps,
        preferredPayoutChain: r.preferredPayoutChain,
        hasSolanaWallet: Boolean(r.walletAddress),
        hasEthWallet: Boolean(r.ethWalletAddress),
        projectedDailyMicroUsdc: projectedByUser.get(r.userId) ?? "0",
      })),
      allTimeCollectors,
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
        solanaTxSig: dist.solanaTxSig,
        dailyVoteRoot: dist.dailyVoteRoot,
        tallyReceiptCid: dist.tallyReceiptCid,
        tallyTxSignature: dist.tallyTxSignature,
        createdAt: dist.createdAt.toISOString(),
      })),
      me,
    }),
    origin
  );
}
