import { NextResponse } from "next/server";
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
import { redactRpcError } from "@/lib/protocol/rpc";
import {
  getPrivyEthRevenueServerWallet,
  getPrivyEthServerWallet,
  getPrivySolanaRevenueServerWallet,
  getPrivySolanaServerWallet,
  provisionPrivyPrizeServerWallets,
} from "@/lib/privy-server-wallets";

export const dynamic = "force-dynamic";

export async function OPTIONS(req: Request) {
  return firstPartyCorsPreflight(req);
}

/**
 * GET: Inspect whether Privy Server Wallets are configured for Solana & Ethereum prize pools and protocol revenue.
 * POST: Provision a brand-new Solana + Ethereum Privy Server Wallet pair (PROTOCOL_ADMIN_SECRET / admin-gated).
 */
export async function GET(req: Request) {
  const origin = req.headers.get("origin");
  const corsHeaders = firstPartyCorsHeaders(origin);
  const authHeader = req.headers.get("authorization");

  if (isExtensionBearerRejected(authHeader)) {
    return extensionBearerRejectedResponse(corsHeaders);
  }

  const rl = await checkRateLimit(`admin:wallets:get:${getClientIp(req)}`, 30, 60);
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

  return withFirstPartyCors(
    NextResponse.json(
      {
        ok: true,
        prizeReserveWallets: {
          solana: getPrivySolanaServerWallet(),
          ethereum: getPrivyEthServerWallet(),
        },
        protocolRevenueWallets: {
          solana: getPrivySolanaRevenueServerWallet(),
          ethereum: getPrivyEthRevenueServerWallet(),
        },
      },
      { headers: { "Cache-Control": "private, no-store" } }
    ),
    origin
  );
}

export async function POST(req: Request) {
  const origin = req.headers.get("origin");
  const corsHeaders = firstPartyCorsHeaders(origin);
  const authHeader = req.headers.get("authorization");

  if (isExtensionBearerRejected(authHeader)) {
    return extensionBearerRejectedResponse(corsHeaders);
  }

  const rl = await checkRateLimit(`admin:wallets:provision:${getClientIp(req)}`, 5, 60, {
    failClosed: true,
  });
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

  const existingSol = getPrivySolanaServerWallet();
  const existingEth = getPrivyEthServerWallet();
  if (existingSol && existingEth) {
    return withFirstPartyCors(
      NextResponse.json(
        {
          ok: true,
          alreadyConfigured: true,
          solana: existingSol,
          ethereum: existingEth,
        },
        { headers: { "Cache-Control": "private, no-store" } }
      ),
      origin
    );
  }

  try {
    const created = await provisionPrivyPrizeServerWallets();
    return withFirstPartyCors(
      NextResponse.json(
        {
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
        },
        { headers: { "Cache-Control": "private, no-store" } }
      ),
      origin
    );
  } catch (err) {
    const message = redactRpcError(err) || "Provisioning failed.";
    return withFirstPartyCors(
      NextResponse.json(
        { error: message },
        { status: 500, headers: { "Cache-Control": "private, no-store" } }
      ),
      origin
    );
  }
}
