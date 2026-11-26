import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getAuthedDbUser } from "@/lib/auth-user";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";
import {
  ETH_PRIZE_CHAIN_ID,
  ETH_USDC_ADDRESS,
  getEthPrizeTreasuryAddress,
  getSolanaPrizeTreasuryAddress,
  getSolanaSplitterProgramId,
  isValidTopicType,
  SOLANA_USDC_MINT,
} from "@/lib/prize-pools/config";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const rl = await checkRateLimit(`pools:list:${getClientIp(req)}`, 60, 60);
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds);
  }

  const { searchParams } = new URL(req.url);
  const topicTypeParam = searchParams.get("topicType")?.trim() || null;

  if (topicTypeParam && !isValidTopicType(topicTypeParam)) {
    return NextResponse.json({ error: "Invalid topicType filter." }, { status: 400 });
  }

  const baseWhere = topicTypeParam ? { topicType: topicTypeParam } : {};

  // Filter & order funded/active pools directly in SQL so empty pools cannot evict funded pools
  const [pools, totals] = await Promise.all([
    prisma.prizePool.findMany({
      where: {
        ...baseWhere,
        OR: [
          { solanaBalanceMicroUsdc: { gt: BigInt(0) } },
          { ethBalanceMicroUsdc: { gt: BigInt(0) } },
          { totalDistributedMicroUsdc: { gt: BigInt(0) } },
        ],
      },
      orderBy: [
        { solanaBalanceMicroUsdc: "desc" },
        { ethBalanceMicroUsdc: "desc" },
        { totalDistributedMicroUsdc: "desc" },
        { updatedAt: "desc" },
      ],
      include: {
        _count: {
          select: { donations: true, distributions: true },
        },
      },
      take: 200,
    }),
    prisma.prizePool.aggregate({
      where: baseWhere,
      _sum: {
        solanaBalanceMicroUsdc: true,
        ethBalanceMicroUsdc: true,
        totalDistributedMicroUsdc: true,
      },
      _count: { _all: true },
    }),
  ]);

  // Final tie-break sort by combined Solana + ETH balance descending
  const sorted = [...pools].sort((a, b) => {
    const balA = a.solanaBalanceMicroUsdc + a.ethBalanceMicroUsdc;
    const balB = b.solanaBalanceMicroUsdc + b.ethBalanceMicroUsdc;
    if (balB !== balA) return balB > balA ? 1 : -1;
    if (b.totalDistributedMicroUsdc !== a.totalDistributedMicroUsdc) {
      return b.totalDistributedMicroUsdc > a.totalDistributedMicroUsdc ? 1 : -1;
    }
    return b.updatedAt.getTime() - a.updatedAt.getTime();
  });

  const totalSolana = totals._sum.solanaBalanceMicroUsdc ?? BigInt(0);
  const totalEth = totals._sum.ethBalanceMicroUsdc ?? BigInt(0);
  const totalDistributed = totals._sum.totalDistributedMicroUsdc ?? BigInt(0);

  const serialized = sorted.map((p) => {
    const totalBal = p.solanaBalanceMicroUsdc + p.ethBalanceMicroUsdc;
    const dailyPayout = (totalBal * BigInt(p.dailyDistributionBps)) / BigInt(10000);

    return {
      id: p.id,
      topicType: p.topicType,
      topicKey: p.topicKey,
      label: p.label || p.topicKey,
      dailyDistributionBps: p.dailyDistributionBps,
      topN: p.topN,
      solanaBalanceMicroUsdc: p.solanaBalanceMicroUsdc.toString(),
      ethBalanceMicroUsdc: p.ethBalanceMicroUsdc.toString(),
      totalBalanceMicroUsdc: totalBal.toString(),
      dailyPayoutMicroUsdc: dailyPayout.toString(),
      totalDonatedMicroUsdc: p.totalDonatedMicroUsdc.toString(),
      totalDistributedMicroUsdc: p.totalDistributedMicroUsdc.toString(),
      lastDistributedAt: p.lastDistributedAt?.toISOString() ?? null,
      donationCount: p._count.donations,
      distributionCount: p._count.distributions,
    };
  });

  // Optional user rewards summary if Bearer token provided
  let me: {
    userId: string;
    walletAddress: string | null;
    ethWalletAddress: string | null;
    preferredPayoutChain: string;
    accruedMicroUsdc: string;
    pendingClaimMicroUsdc: string;
    onchainClaimableMicroUsdc: string;
    claimedMicroUsdc: string;
  } | null = null;

  const authHeader = req.headers.get("authorization");
  if (authHeader) {
    const user = await getAuthedDbUser(authHeader).catch(() => null);
    if (user) {
      const earnings = await prisma.prizePoolEarning.findMany({
        where: { userId: user.id },
        select: { status: true, amountMicroUsdc: true },
      });
      let accrued = BigInt(0);
      let pendingClaim = BigInt(0);
      let onchainClaimable = BigInt(0);
      let claimed = BigInt(0);
      for (const e of earnings) {
        if (e.status === "accrued") accrued += e.amountMicroUsdc;
        else if (e.status === "claiming" || e.status === "broadcast") {
          pendingClaim += e.amountMicroUsdc;
        } else if (e.status === "onchain_claimable") {
          onchainClaimable += e.amountMicroUsdc;
        } else if (e.status === "claimed") {
          claimed += e.amountMicroUsdc;
        }
      }
      me = {
        userId: user.id,
        walletAddress: user.walletAddress,
        ethWalletAddress: user.ethWalletAddress,
        preferredPayoutChain: user.preferredPayoutChain,
        accruedMicroUsdc: accrued.toString(),
        pendingClaimMicroUsdc: pendingClaim.toString(),
        onchainClaimableMicroUsdc: onchainClaimable.toString(),
        claimedMicroUsdc: claimed.toString(),
      };
    }
  }

  return NextResponse.json({
    summary: {
      poolCount: serialized.length,
      totalPoolCount: totals._count._all,
      totalTvlMicroUsdc: (totalSolana + totalEth).toString(),
      totalSolanaMicroUsdc: totalSolana.toString(),
      totalEthMicroUsdc: totalEth.toString(),
      totalDistributedMicroUsdc: totalDistributed.toString(),
    },
    rails: {
      solanaUsdcMint: SOLANA_USDC_MINT,
      solanaTreasury: getSolanaPrizeTreasuryAddress(),
      solanaSplitterProgramId: getSolanaSplitterProgramId(),
      ethUsdcAddress: ETH_USDC_ADDRESS,
      ethChainId: ETH_PRIZE_CHAIN_ID,
      ethTreasury: getEthPrizeTreasuryAddress(),
    },
    pools: serialized,
    me,
  });
}
