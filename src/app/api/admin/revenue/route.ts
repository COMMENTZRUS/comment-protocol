import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import {
  adminNotConfiguredResponse,
  cronAuthFailureResponse,
  getAdminSecrets,
  verifyAdminBearer,
} from "@/lib/cron-auth";
import {
  extensionBearerRejectedResponse,
  isExtensionBearerRejected,
} from "@/lib/auth-user";
import {
  firstPartyCorsHeaders,
  firstPartyCorsPreflight,
  withFirstPartyCors,
} from "@/lib/protocol/cors";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";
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

export async function OPTIONS(req: Request) {
  return firstPartyCorsPreflight(req);
}

/**
 * GET /api/admin/revenue (PROTOCOL_ADMIN_SECRET / admin-gated)
 * Returns Comment Protocol revenue totals (3.5% protocol fee), split by chain and
 * on-chain settlement status, along with the dedicated Privy Revenue Server Wallets.
 */
export async function GET(req: Request) {
  const origin = req.headers.get("origin");
  const corsHeaders = firstPartyCorsHeaders(origin);
  const authHeader = req.headers.get("authorization");

  if (isExtensionBearerRejected(authHeader)) {
    return extensionBearerRejectedResponse(corsHeaders);
  }

  const rl = await checkRateLimit(`admin:revenue:get:${getClientIp(req)}`, 30, 60);
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds, corsHeaders);
  }

  const secrets = getAdminSecrets();
  if (secrets.length === 0) {
    return withFirstPartyCors(adminNotConfiguredResponse(), origin);
  }
  if (!verifyAdminBearer(authHeader)) {
    return withFirstPartyCors(cronAuthFailureResponse(), origin);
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

  return withFirstPartyCors(
    NextResponse.json(
      {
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
      },
      { headers: { "Cache-Control": "private, no-store" } }
    ),
    origin
  );
}
