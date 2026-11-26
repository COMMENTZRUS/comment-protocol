import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getAuthedDbUser } from "@/lib/auth-user";
import {
  ETH_PRIZE_CHAIN_ID,
  ETH_USDC_ADDRESS,
  getEthPrizeTreasuryAddress,
  getSolanaPrizeTreasuryAddress,
  SOLANA_USDC_MINT,
} from "@/lib/prize-pools/config";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const authed = await getAuthedDbUser(req.headers.get("authorization"));
  if (!authed) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const [user, earnings, ledger, withdrawals] = await Promise.all([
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
    prisma.prizePoolEarning.findMany({
      where: { userId: authed.id },
      include: {
        pool: {
          select: {
            id: true,
            topicType: true,
            topicKey: true,
            label: true,
          },
        },
      },
      orderBy: { createdAt: "desc" },
      take: 250,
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
    return NextResponse.json({ error: "User not found" }, { status: 404 });
  }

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

  for (const e of earnings) {
    let bucket = byPool.get(e.poolId);
    if (!bucket) {
      bucket = {
        poolId: e.poolId,
        topicType: e.pool.topicType,
        topicKey: e.pool.topicKey,
        label: e.pool.label || e.pool.topicKey,
        accruedMicroUsdc: BigInt(0),
        claimedMicroUsdc: BigInt(0),
      };
      byPool.set(e.poolId, bucket);
    }
    if (e.status === "accrued" || e.status === "claiming") {
      prizePoolAccrued += e.amountMicroUsdc;
      bucket.accruedMicroUsdc += e.amountMicroUsdc;
    } else if (e.status === "claimed") {
      prizePoolClaimed += e.amountMicroUsdc;
      bucket.claimedMicroUsdc += e.amountMicroUsdc;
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

  return NextResponse.json({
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
}
