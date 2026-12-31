import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getAuthedDbUser } from "@/lib/auth-user";
import {
  ETH_PRIZE_CHAIN_ID,
  ETH_USDC_ADDRESS,
  getEthFeeAddress,
  getEthPrizeTreasuryAddress,
  getSolanaFeeAddress,
  getSolanaPrizeTreasuryAddress,
  SOLANA_USDC_MINT,
} from "@/lib/prize-pools/config";
import { firstPartyCorsPreflight, withFirstPartyCors } from "@/lib/protocol/cors";

export const dynamic = "force-dynamic";

export async function OPTIONS(req: NextRequest) {
  return firstPartyCorsPreflight(req);
}

export async function GET(req: NextRequest) {
  const origin = req.headers.get("origin");
  const authed = await getAuthedDbUser(req.headers.get("authorization"));
  if (!authed) {
    return withFirstPartyCors(NextResponse.json({ error: "Unauthorized" }, { status: 401 }), origin);
  }

  const [user, groupedEarnings, ledger, withdrawals] = await Promise.all([
    prisma.user.findUnique({
      where: { id: authed.id },
      select: {
        id: true,
        username: true,
        walletAddress: true,
        ethWalletAddress: true,
        preferredPayoutChain: true,
        commentEarningsMicroUsdc: true,
        reputationMicroUsdc: true,
        tipJarMicroUsdc: true,
        tipDestination: true,
      },
    }),
    prisma.prizePoolEarning.groupBy({
      by: ["poolId", "status"],
      where: { userId: authed.id },
      _sum: { amountMicroUsdc: true, collectedMicroUsdc: true },
    }),
    prisma.userWalletLedger.findMany({
      where: { userId: authed.id },
      orderBy: { createdAt: "desc" },
      take: 30,
    }),
    prisma.userWithdrawalRequest.findMany({
      where: { userId: authed.id },
      orderBy: { createdAt: "desc" },
      take: 20,
    }),
  ]);

  if (!user) {
    return withFirstPartyCors(NextResponse.json({ error: "User not found" }, { status: 404 }), origin);
  }

  const poolIds = Array.from(new Set(groupedEarnings.map((g) => g.poolId)));
  const poolRows =
    poolIds.length > 0
      ? await prisma.prizePool.findMany({
          where: { id: { in: poolIds } },
          select: {
            id: true,
            topicType: true,
            topicKey: true,
            label: true,
          },
        })
      : [];
  const poolMetaById = new Map(poolRows.map((p) => [p.id, p]));

  let prizePoolAccrued = BigInt(0);
  let prizePoolClaimed = BigInt(0);

  const byPool = new Map<
    string,
    {
      poolId: string;
      topicType: string;
      topicKey: string;
      label: string;
      accruedMicroUsdc: bigint;
      claimedMicroUsdc: bigint;
    }
  >();

  for (const row of groupedEarnings) {
    const amt = row._sum.amountMicroUsdc ?? BigInt(0);
    if (amt <= BigInt(0)) continue;
    const meta = poolMetaById.get(row.poolId);
    let bucket = byPool.get(row.poolId);
    if (!bucket) {
      bucket = {
        poolId: row.poolId,
        topicType: meta?.topicType ?? "domain",
        topicKey: meta?.topicKey ?? row.poolId,
        label: meta?.label || meta?.topicKey || row.poolId,
        accruedMicroUsdc: BigInt(0),
        claimedMicroUsdc: BigInt(0),
      };
      byPool.set(row.poolId, bucket);
    }
    if (row.status === "accrued" || row.status === "claiming") {
      const partial = row._sum.collectedMicroUsdc ?? BigInt(0);
      const remaining = amt > partial ? amt - partial : BigInt(0);
      prizePoolAccrued += remaining;
      bucket.accruedMicroUsdc += remaining;
      if (partial > BigInt(0)) {
        prizePoolClaimed += partial;
        bucket.claimedMicroUsdc += partial;
      }
    } else if (row.status === "claimed") {
      prizePoolClaimed += amt;
      bucket.claimedMicroUsdc += amt;
    }
  }

  const poolBreakdown = Array.from(byPool.values())
    .filter((p) => p.accruedMicroUsdc > BigInt(0) || p.claimedMicroUsdc > BigInt(0))
    .sort((a, b) =>
      b.accruedMicroUsdc !== a.accruedMicroUsdc
        ? b.accruedMicroUsdc > a.accruedMicroUsdc
          ? 1
          : -1
        : b.claimedMicroUsdc > a.claimedMicroUsdc
          ? 1
          : -1
    )
    .map((p) => ({
      poolId: p.poolId,
      topicType: p.topicType,
      topicKey: p.topicKey,
      label: p.label,
      accruedMicroUsdc: p.accruedMicroUsdc.toString(),
      claimedMicroUsdc: p.claimedMicroUsdc.toString(),
    }));

  const res = NextResponse.json({
    username: user.username,
    walletAddress: user.walletAddress,
    ethWalletAddress: user.ethWalletAddress,
    preferredPayoutChain: user.preferredPayoutChain,
    commentEarningsMicroUsdc: user.commentEarningsMicroUsdc.toString(),
    reputationMicroUsdc: user.reputationMicroUsdc.toString(),
    tipJarMicroUsdc: user.tipJarMicroUsdc.toString(),
    tipDestination: user.tipDestination || "comment_earnings",
    prizePools: {
      accruedMicroUsdc: prizePoolAccrued.toString(),
      claimedMicroUsdc: prizePoolClaimed.toString(),
      pools: poolBreakdown,
    },
    config: {
      solanaTreasury: getSolanaPrizeTreasuryAddress(),
      ethereumTreasury: getEthPrizeTreasuryAddress(),
      revenueSolanaTreasury: getSolanaFeeAddress(),
      revenueEthereumTreasury: getEthFeeAddress(),
      solanaUsdcMint: SOLANA_USDC_MINT,
      ethereumUsdcContract: ETH_USDC_ADDRESS,
      ethChainId: ETH_PRIZE_CHAIN_ID,
    },
    ledger: ledger.map((row) => ({
      id: row.id,
      wallet: row.wallet,
      kind: row.kind,
      amountMicroUsdc: row.amountMicroUsdc.toString(),
      chain: row.chain,
      txHash: row.txHash,
      note: row.note,
      createdAt: row.createdAt.toISOString(),
    })),
    withdrawals: withdrawals.map((w) => ({
      id: w.id,
      amountMicroUsdc: w.amountMicroUsdc.toString(),
      chain: w.chain,
      destinationAddress: w.destinationAddress,
      status: w.status,
      payoutTxHash: w.payoutTxHash,
      createdAt: w.createdAt.toISOString(),
    })),
  });
  res.headers.set("Cache-Control", "private, no-store");
  return withFirstPartyCors(res, origin);
}
