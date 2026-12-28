import { NextRequest, NextResponse } from "next/server";
import {
  extensionBearerRejectedResponse,
  getAuthedDbUser,
  getAuthedPrivyUser,
  isExtensionBearerRejected,
} from "@/lib/auth-user";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";
import {
  firstPartyCorsHeaders,
  firstPartyCorsPreflight,
  withFirstPartyCors,
} from "@/lib/protocol/cors";
import { redactRpcError } from "@/lib/protocol/rpc";
import {
  getPrivyUserEthWallets,
  verifyPrivyUserOwnsSolanaWallet,
} from "@/lib/privy";
import { UnconfirmedBroadcastError } from "@/lib/privy-server-wallets";
import {
  isValidEthAddress,
  isValidPayoutChain,
  isValidSolanaAddress,
} from "@/lib/prize-pools/config";
import {
  claimUserRewards,
  collectUserRewardsToWallet,
} from "@/lib/prize-pools/service";

export const dynamic = "force-dynamic";

export async function OPTIONS(req: NextRequest) {
  return firstPartyCorsPreflight(req);
}

export async function POST(req: NextRequest) {
  const origin = req.headers.get("origin");
  const corsHeaders = firstPartyCorsHeaders(origin);
  const respond = (payload: unknown, status = 200) => {
    const res = NextResponse.json(payload, { status });
    res.headers.set("Cache-Control", "private, no-store");
    return withFirstPartyCors(res, origin);
  };

  const rl = await checkRateLimit(`pool-claim:${getClientIp(req)}`, 10, 60, {
    failClosed: true,
  });
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds, corsHeaders);
  }

  let body: {
    mode?: string;
    chain?: string;
    destinationAddress?: string;
    poolId?: string;
  };
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return respond({ error: "Invalid JSON body." }, 400);
  }

  const authHeader = req.headers.get("authorization");

  // Optional zero-gas "wallet" collection mode: moves accrued off-chain earnings into Comment Earnings
  if (body.mode === "wallet") {
    const user = await getAuthedDbUser(authHeader);
    if (!user) {
      return respond({ error: "Sign in required to claim USDC rewards." }, 401);
    }
    try {
      const collected = await collectUserRewardsToWallet({
        userId: user.id,
        poolId: body.poolId?.trim() || undefined,
      });
      return respond({
        ok: true,
        mode: "wallet",
        collectedMicroUsdc: collected.collectedMicroUsdc.toString(),
        earningCount: collected.earningCount,
        commentEarningsMicroUsdc: collected.commentEarningsMicroUsdc.toString(),
      });
    } catch (err) {
      const message = redactRpcError(err);
      return respond({ error: message }, 400);
    }
  }

  // C-V4-03: On-chain payout claims MUST reject `ext_v1.` session tokens with HTTP 403
  if (isExtensionBearerRejected(authHeader)) {
    return extensionBearerRejectedResponse(corsHeaders);
  }

  const user = await getAuthedPrivyUser(authHeader);
  if (!user) {
    return respond({ error: "Sign in required to claim USDC rewards." }, 401);
  }

  const chainRaw = (body.chain ?? user.preferredPayoutChain ?? "solana")
    .trim()
    .toLowerCase();
  if (!isValidPayoutChain(chainRaw)) {
    return respond({ error: "chain must be 'solana' or 'ethereum'." }, 400);
  }

  const rawDestination = (
    body.destinationAddress?.trim() ||
    (chainRaw === "ethereum" ? user.ethWalletAddress : user.walletAddress) ||
    ""
  ).trim();
  const destinationAddress =
    chainRaw === "ethereum" ? rawDestination.toLowerCase() : rawDestination;

  if (chainRaw === "solana" && !isValidSolanaAddress(destinationAddress)) {
    return respond(
      { error: "Connect or enter a valid Solana wallet address to receive USDC on Solana." },
      400
    );
  }
  if (chainRaw === "ethereum" && !isValidEthAddress(destinationAddress)) {
    return respond(
      { error: "Connect or enter a valid Ethereum (0x...) wallet address to receive USDC on Ethereum." },
      400
    );
  }

  // Verify destinationAddress is linked to caller's Privy account (C-V4-02)
  if (chainRaw === "solana") {
    const ownsSol = await verifyPrivyUserOwnsSolanaWallet(
      user.privyDid,
      destinationAddress,
      true
    );
    if (!ownsSol) {
      return respond(
        { error: "Destination Solana wallet must be linked to your Privy account." },
        403
      );
    }
  } else {
    const ethWallets = await getPrivyUserEthWallets(user.privyDid, true);
    const ownsEth = ethWallets.some((w) => w.toLowerCase() === destinationAddress);
    if (!ownsEth) {
      return respond(
        { error: "Destination Ethereum wallet must be linked to your Privy account." },
        403
      );
    }
  }

  try {
    const result = await claimUserRewards({
      userId: user.id,
      chain: chainRaw,
      destinationAddress,
      poolId: body.poolId?.trim() || undefined,
    });

    return respond({
      ok: true,
      claimedMicroUsdc: result.claimedMicroUsdc.toString(),
      earningCount: result.earningCount,
      chain: result.chain,
      destinationAddress: result.destinationAddress,
      txHash: result.txHash,
    });
  } catch (err) {
    if (err instanceof UnconfirmedBroadcastError) {
      return respond(
        {
          ok: true,
          pending: true,
          chain: chainRaw,
          destinationAddress,
          txHash: err.txHash,
          message:
            "Your payout was broadcast and is awaiting on-chain confirmation. It will reconcile automatically.",
        },
        202
      );
    }
    const message = redactRpcError(err);
    return respond({ error: message }, 400);
  }
}
