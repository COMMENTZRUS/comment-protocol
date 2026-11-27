import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import {
  cronAuthFailureResponse,
  cronNotConfiguredResponse,
  getCronSecrets,
  verifyCronBearer,
} from "@/lib/cron-auth";
import {
  formatMicroUsdc,
  getEthFeeAddress,
  getSolanaFeeAddress,
} from "@/lib/prize-pools/config";
import { DOMAIN_MINT_TREASURY_BPS } from "@/lib/domain-mint-payment";
import {
  getPrivyEthRevenueServerWallet,
  getPrivySolanaRevenueServerWallet,
} from "@/lib/privy-server-wallets";

export const dynamic = "force-dynamic";

/**
 * GET /api/admin/revenue (CRON_SECRET gated)
 * Returns Comment Protocol revenue totals (3.5% protocol fee), split by chain and
 * on-chain settlement status, along with the dedicated Privy Revenue Server Wallets.
 */
export async function GET(req: Request) {
  const secrets = getCronSecrets();
  if (secrets.length === 0) return cronNotConfiguredResponse();
  if (!verifyCronBearer(req.headers.get("authorization"))) {
    return cronAuthFailureResponse();
  }

  const events = await prisma.protocolRevenueEvent.findMany({
    orderBy: { createdAt: "desc" },
    take: 200,
    include: {
      user: { select: { username: true } },
    },
  });

  let totalFeeMicro = BigInt(0);
  let totalGrossMicro = BigInt(0);
  let solanaFeeMicro = BigInt(0);
  let ethereumFeeMicro = BigInt(0);
  let settledFeeMicro = BigInt(0);
  let pendingSweepFeeMicro = BigInt(0);

  for (const ev of events) {
    totalFeeMicro += ev.feeAmountMicroUsdc;
    totalGrossMicro += ev.grossAmountMicroUsdc;
    if (ev.chain === "solana") solanaFeeMicro += ev.feeAmountMicroUsdc;
    else ethereumFeeMicro += ev.feeAmountMicroUsdc;
    if (ev.settledOnChain) settledFeeMicro += ev.feeAmountMicroUsdc;
    else pendingSweepFeeMicro += ev.feeAmountMicroUsdc;
  }

  return NextResponse.json({
    ok: true,
    feeBps: DOMAIN_MINT_TREASURY_BPS,
    feePercent: `${(DOMAIN_MINT_TREASURY_BPS / 100).toFixed(1)}%`,
    revenueWallets: {
      solana: getPrivySolanaRevenueServerWallet() ?? {
        id: null,
        address: getSolanaFeeAddress(),
      },
      ethereum: getPrivyEthRevenueServerWallet() ?? {
        id: null,
        address: getEthFeeAddress(),
      },
    },
    summary: {
      eventCount: events.length,
      totalRevenueMicroUsdc: totalFeeMicro.toString(),
      totalRevenueUsd: formatMicroUsdc(totalFeeMicro),
      totalGrossVolumeMicroUsdc: totalGrossMicro.toString(),
      totalGrossVolumeUsd: formatMicroUsdc(totalGrossMicro),
      solanaRevenueMicroUsdc: solanaFeeMicro.toString(),
      solanaRevenueUsd: formatMicroUsdc(solanaFeeMicro),
      ethereumRevenueMicroUsdc: ethereumFeeMicro.toString(),
      ethereumRevenueUsd: formatMicroUsdc(ethereumFeeMicro),
      settledOnChainMicroUsdc: settledFeeMicro.toString(),
      settledOnChainUsd: formatMicroUsdc(settledFeeMicro),
      pendingSweepMicroUsdc: pendingSweepFeeMicro.toString(),
      pendingSweepUsd: formatMicroUsdc(pendingSweepFeeMicro),
    },
    recentEvents: events.slice(0, 50).map((ev) => ({
      id: ev.id,
      source: ev.source,
      chain: ev.chain,
      topicType: ev.topicType,
      topicKey: ev.topicKey,
      txHash: ev.txHash,
      payerAddress: ev.payerAddress,
      username: ev.user?.username ?? null,
      revenueWalletAddress: ev.revenueWalletAddress,
      grossAmountMicroUsdc: ev.grossAmountMicroUsdc.toString(),
      feeBps: ev.feeBps,
      feeAmountMicroUsdc: ev.feeAmountMicroUsdc.toString(),
      feeUsd: formatMicroUsdc(ev.feeAmountMicroUsdc),
      poolSeedMicroUsdc: ev.poolSeedMicroUsdc.toString(),
      settledOnChain: ev.settledOnChain,
      settlementTxHash: ev.settlementTxHash,
      createdAt: ev.createdAt.toISOString(),
    })),
  });
}
