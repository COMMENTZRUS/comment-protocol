import { NextResponse } from "next/server";
import {
  cronAuthFailureResponse,
  cronNotConfiguredResponse,
  getCronSecrets,
  verifyCronBearer,
} from "@/lib/cron-auth";
import {
  getPrivyEthRevenueServerWallet,
  getPrivyEthServerWallet,
  getPrivySolanaRevenueServerWallet,
  getPrivySolanaServerWallet,
  provisionPrivyPrizeServerWallets,
} from "@/lib/privy-server-wallets";

export const dynamic = "force-dynamic";

/**
 * GET: Inspect whether Privy Server Wallets are configured for Solana & Ethereum prize pools and protocol revenue.
 * POST: Provision a brand-new Solana + Ethereum Privy Server Wallet pair (admin / CRON_SECRET gated).
 */
export async function GET(req: Request) {
  const secrets = getCronSecrets();
  if (secrets.length === 0) return cronNotConfiguredResponse();
  if (!verifyCronBearer(req.headers.get("authorization"))) {
    return cronAuthFailureResponse();
  }

  return NextResponse.json({
    ok: true,
    prizeReserveWallets: {
      solana: getPrivySolanaServerWallet(),
      ethereum: getPrivyEthServerWallet(),
    },
    protocolRevenueWallets: {
      solana: getPrivySolanaRevenueServerWallet(),
      ethereum: getPrivyEthRevenueServerWallet(),
    },
  });
}

export async function POST(req: Request) {
  const secrets = getCronSecrets();
  if (secrets.length === 0) return cronNotConfiguredResponse();
  if (!verifyCronBearer(req.headers.get("authorization"))) {
    return cronAuthFailureResponse();
  }

  const existingSol = getPrivySolanaServerWallet();
  const existingEth = getPrivyEthServerWallet();
  if (existingSol && existingEth) {
    return NextResponse.json({
      ok: true,
      alreadyConfigured: true,
      solana: existingSol,
      ethereum: existingEth,
    });
  }

  try {
    const created = await provisionPrivyPrizeServerWallets();
    return NextResponse.json({
      ok: true,
      alreadyConfigured: false,
      solana: created.solana,
      ethereum: created.ethereum,
      vercelEnvVarsToSet: {
        PRIVY_SOLANA_PRIZE_WALLET_ID: created.solana.id,
        NEXT_PUBLIC_SOLANA_PRIZE_TREASURY_ADDRESS: created.solana.address,
        PRIVY_ETH_PRIZE_WALLET_ID: created.ethereum.id,
        NEXT_PUBLIC_ETH_PRIZE_TREASURY_ADDRESS: created.ethereum.address,
      },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Provisioning failed.";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
