import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { applyEdgeCacheHeaders } from "@/lib/api-helpers";
import { getAuthedDbUser } from "@/lib/auth-user";
import { v1CorsPreflight, withV1Cors } from "@/lib/protocol/cors";
import {
  PRIVATE_TOPNEWS_BOARDS,
  PUBLIC_TOPNEWS_BOARD_SLUGS,
  resolveTopNewsBoardInfo,
} from "@/lib/protocol/category";
import {
  deriveSolanaPoolAddresses,
  ETH_PRIZE_CHAIN_ID,
  ETH_USDC_ADDRESS,
  getEthFeeAddress,
  getEthPrizeTreasuryAddress,
  getSolanaFeeAddress,
  getSolanaPrizeTreasuryAddress,
  getSolanaSplitterProgramId,
  isValidTopicType,
  MIN_POOL_DISTRIBUTION_MICRO_USDC,
  PRIZE_POOL_FEE_BPS,
  PRIZE_POOL_SHARE_BPS,
  SOLANA_USDC_MINT,
} from "@/lib/prize-pools/config";

export const dynamic = "force-dynamic";

function isPrivateBoardPool(topicType: string, topicKey: string): boolean {
  if (topicType !== "board") return false;
  const lower = topicKey.trim().toLowerCase();
  if (!lower.startsWith("topnews:")) return false;
  const rawSlug = lower.slice("topnews:".length);
  if (PRIVATE_TOPNEWS_BOARDS.has(rawSlug)) return true;
  const info = resolveTopNewsBoardInfo(rawSlug);
  return Boolean(info && PRIVATE_TOPNEWS_BOARDS.has(info.slug));
}

export async function OPTIONS(req: NextRequest) {
  return v1CorsPreflight(req);
}

export async function GET(req: NextRequest) {
  const origin = req.headers.get("origin");
  const { searchParams } = new URL(req.url);
  const topicTypeParam = searchParams.get("topicType")?.trim().toLowerCase() || null;
  const topicKeyPrefix = searchParams.get("topicKeyPrefix")?.trim().toLowerCase() || null;

  if (topicTypeParam && !isValidTopicType(topicTypeParam)) {
    return withV1Cors(
      NextResponse.json({ error: "Invalid topicType filter." }, { status: 400 }),
      origin
    );
  }

  const pools = await prisma.prizePool.findMany({
    where: {
      ...(topicTypeParam ? { topicType: topicTypeParam } : {}),
      ...(topicKeyPrefix ? { topicKey: { startsWith: topicKeyPrefix } } : {}),
    },
    include: {
      _count: {
        select: { donations: true, distributions: true },
      },
    },
    take: 200,
  });

  const publicPools = pools.filter((p) => !isPrivateBoardPool(p.topicType, p.topicKey));

  // Sort by combined USDC balance descending, then total distributed descending
  const sorted = [...publicPools].sort((a, b) => {
    const balA = a.solanaBalanceMicroUsdc + a.ethBalanceMicroUsdc;
    const balB = b.solanaBalanceMicroUsdc + b.ethBalanceMicroUsdc;
    if (balB !== balA) return balB > balA ? 1 : -1;
    if (b.totalDistributedMicroUsdc !== a.totalDistributedMicroUsdc) {
      return b.totalDistributedMicroUsdc > a.totalDistributedMicroUsdc ? 1 : -1;
    }
    return b.updatedAt.getTime() - a.updatedAt.getTime();
  });

  let totalSolana = BigInt(0);
  let totalEth = BigInt(0);
  let totalDistributed = BigInt(0);

  const serialized = sorted.map((p) => {
    const totalBal = p.solanaBalanceMicroUsdc + p.ethBalanceMicroUsdc;
    const dailyPayout = (totalBal * BigInt(p.dailyDistributionBps)) / BigInt(10000);
    const derivedSol = deriveSolanaPoolAddresses(p.topicType, p.topicKey);
    totalSolana += p.solanaBalanceMicroUsdc;
    totalEth += p.ethBalanceMicroUsdc;
    totalDistributed += p.totalDistributedMicroUsdc;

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
      solanaSplitterPda: p.solanaSplitterPda || derivedSol.splitterPda,
      solanaVaultAta: derivedSol.reserveUsdcAta,
      solanaSplitterVaultAta: derivedSol.splitterUsdcAta,
      donationCount: p._count.donations,
      distributionCount: p._count.distributions,
    };
  });

  // Ensure all 26 public TopNews boards include their deterministic Solana splitter PDA & Vault ATA
  // even before the first donation creates a persistent PrizePool row (no DB writes on public GET).
  if (topicTypeParam === "board" && topicKeyPrefix === "topnews:") {
    const existingKeys = new Set(serialized.map((p) => p.topicKey.toLowerCase()));
    for (const slug of PUBLIC_TOPNEWS_BOARD_SLUGS) {
      const topicKey = `topnews:${slug}`;
      if (existingKeys.has(topicKey)) continue;
      const derivedSol = deriveSolanaPoolAddresses("board", topicKey);
      const info = resolveTopNewsBoardInfo(slug);
      serialized.push({
        id: `virtual:board:${topicKey}`,
        topicType: "board",
        topicKey,
        label: info?.categoryTag ?? slug,
        dailyDistributionBps: 100,
        topN: 30,
        solanaBalanceMicroUsdc: "0",
        ethBalanceMicroUsdc: "0",
        totalBalanceMicroUsdc: "0",
        dailyPayoutMicroUsdc: "0",
        totalDonatedMicroUsdc: "0",
        totalDistributedMicroUsdc: "0",
        lastDistributedAt: null,
        solanaSplitterPda: derivedSol.splitterPda,
        solanaVaultAta: derivedSol.reserveUsdcAta,
        solanaSplitterVaultAta: derivedSol.splitterUsdcAta,
        donationCount: 0,
        distributionCount: 0,
      });
    }
  }

  // Optional user rewards summary if Bearer token provided
  let me: {
    userId: string;
    walletAddress: string | null;
    ethWalletAddress: string | null;
    preferredPayoutChain: string;
    accruedMicroUsdc: string;
    claimedMicroUsdc: string;
  } | null = null;

  const authHeader = req.headers.get("authorization");
  if (authHeader) {
    const user = await getAuthedDbUser(authHeader).catch(() => null);
    if (user) {
      // L-V4-09: Account for partial `collectedMicroUsdc` on accrued/claiming earnings
      const earningGroups = await prisma.prizePoolEarning.groupBy({
        by: ["status"],
        where: { userId: user.id },
        _sum: { amountMicroUsdc: true, collectedMicroUsdc: true },
      });
      let accrued = BigInt(0);
      let claimed = BigInt(0);
      for (const e of earningGroups) {
        const amt = e._sum.amountMicroUsdc ?? BigInt(0);
        if (e.status === "accrued" || e.status === "claiming") {
          const partial = e._sum.collectedMicroUsdc ?? BigInt(0);
          accrued += amt > partial ? amt - partial : BigInt(0);
          claimed += partial;
        } else if (e.status === "claimed") {
          claimed += amt;
        }
      }
      me = {
        userId: user.id,
        walletAddress: user.walletAddress,
        ethWalletAddress: user.ethWalletAddress,
        preferredPayoutChain: user.preferredPayoutChain,
        accruedMicroUsdc: accrued.toString(),
        claimedMicroUsdc: claimed.toString(),
      };
    }
  }

  const res = NextResponse.json({
    summary: {
      poolCount: serialized.length,
      totalTvlMicroUsdc: (totalSolana + totalEth).toString(),
      totalSolanaMicroUsdc: totalSolana.toString(),
      totalEthMicroUsdc: totalEth.toString(),
      totalDistributedMicroUsdc: totalDistributed.toString(),
      poolShareBps: PRIZE_POOL_SHARE_BPS,
      protocolFeeBps: PRIZE_POOL_FEE_BPS,
      minActivationMicroUsdc: MIN_POOL_DISTRIBUTION_MICRO_USDC.toString(),
    },
    rails: {
      solanaUsdcMint: SOLANA_USDC_MINT,
      solanaTreasury: getSolanaPrizeTreasuryAddress(),
      solanaRevenueAddress: getSolanaFeeAddress(),
      solanaSplitterProgramId: getSolanaSplitterProgramId(),
      ethUsdcAddress: ETH_USDC_ADDRESS,
      ethChainId: ETH_PRIZE_CHAIN_ID,
      ethTreasury: getEthPrizeTreasuryAddress(),
      ethRevenueAddress: getEthFeeAddress(),
    },
    pools: serialized,
    me,
  });
  return applyEdgeCacheHeaders(
    res,
    req,
    "public, s-maxage=30, stale-while-revalidate=120",
    { branchesOnAuth: true },
  );
}
