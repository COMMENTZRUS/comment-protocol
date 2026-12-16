import { NextRequest, NextResponse } from "next/server";
import { getAuthedDbUser } from "@/lib/auth-user";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";
import { v1CorsHeaders, v1CorsPreflight, withV1Cors } from "@/lib/protocol/cors";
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
  return v1CorsPreflight(req);
}

export async function POST(req: NextRequest) {
  const origin = req.headers.get("origin");
  const corsHeaders = v1CorsHeaders(origin);

  const rl = await checkRateLimit(`pool-claim:${getClientIp(req)}`, 10, 60);
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds, corsHeaders);
  }

  const user = await getAuthedDbUser(req.headers.get("authorization"));
  if (!user) {
    return withV1Cors(
      NextResponse.json({ error: "Sign in required to claim USDC rewards." }, { status: 401 }),
      origin
    );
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
    return withV1Cors(NextResponse.json({ error: "Invalid JSON body." }, { status: 400 }), origin);
  }

  // Optional zero-gas "wallet" collection mode: moves accrued off-chain earnings into Comment Earnings
  if (body.mode === "wallet") {
    try {
      const collected = await collectUserRewardsToWallet({
        userId: user.id,
        poolId: body.poolId?.trim() || undefined,
      });
      return withV1Cors(
        NextResponse.json({
          ok: true,
          mode: "wallet",
          collectedMicroUsdc: collected.collectedMicroUsdc.toString(),
          earningCount: collected.earningCount,
          commentEarningsMicroUsdc: collected.commentEarningsMicroUsdc.toString(),
        }),
        origin
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : "Collection failed.";
      return withV1Cors(NextResponse.json({ error: message }, { status: 400 }), origin);
    }
  }

  const chainRaw = (body.chain ?? user.preferredPayoutChain ?? "solana")
    .trim()
    .toLowerCase();
  if (!isValidPayoutChain(chainRaw)) {
    return withV1Cors(
      NextResponse.json({ error: "chain must be 'solana' or 'ethereum'." }, { status: 400 }),
      origin
    );
  }

  const destinationAddress = (
    body.destinationAddress?.trim() ||
    (chainRaw === "ethereum" ? user.ethWalletAddress : user.walletAddress) ||
    ""
  ).trim();

  if (chainRaw === "solana" && !isValidSolanaAddress(destinationAddress)) {
    return withV1Cors(
      NextResponse.json(
        { error: "Connect or enter a valid Solana wallet address to receive USDC on Solana." },
        { status: 400 }
      ),
      origin
    );
  }
  if (chainRaw === "ethereum" && !isValidEthAddress(destinationAddress)) {
    return withV1Cors(
      NextResponse.json(
        { error: "Connect or enter a valid Ethereum (0x...) wallet address to receive USDC on Ethereum." },
        { status: 400 }
      ),
      origin
    );
  }

  try {
    const result = await claimUserRewards({
      userId: user.id,
      chain: chainRaw,
      destinationAddress,
      poolId: body.poolId?.trim() || undefined,
    });

    return withV1Cors(
      NextResponse.json({
        ok: true,
        claimedMicroUsdc: result.claimedMicroUsdc.toString(),
        earningCount: result.earningCount,
        chain: result.chain,
        destinationAddress: result.destinationAddress,
        txHash: result.txHash,
      }),
      origin
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : "Claim failed.";
    return withV1Cors(NextResponse.json({ error: message }, { status: 400 }), origin);
  }
}
