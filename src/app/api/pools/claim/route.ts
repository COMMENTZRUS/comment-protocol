import { NextRequest, NextResponse } from "next/server";
import { getAuthedDbUser } from "@/lib/auth-user";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";
import {
  isValidEthAddress,
  isValidPayoutChain,
  isValidSolanaAddress,
} from "@/lib/prize-pools/config";
import { claimUserRewards } from "@/lib/prize-pools/service";

export async function POST(req: NextRequest) {
  const rl = await checkRateLimit(`pool-claim:${getClientIp(req)}`, 10, 60);
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds);
  }

  const user = await getAuthedDbUser(req.headers.get("authorization"));
  if (!user) {
    return NextResponse.json({ error: "Sign in required to claim USDC rewards." }, { status: 401 });
  }

  let body: {
    chain?: string;
    destinationAddress?: string;
    poolId?: string;
  };
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }

  const chainRaw = (body.chain ?? user.preferredPayoutChain ?? "solana")
    .trim()
    .toLowerCase();
  if (!isValidPayoutChain(chainRaw)) {
    return NextResponse.json(
      { error: "chain must be 'solana' or 'ethereum'." },
      { status: 400 }
    );
  }

  const destinationAddress = (
    body.destinationAddress?.trim() ||
    (chainRaw === "ethereum" ? user.ethWalletAddress : user.walletAddress) ||
    ""
  ).trim();

  if (chainRaw === "solana" && !isValidSolanaAddress(destinationAddress)) {
    return NextResponse.json(
      { error: "Connect or enter a valid Solana wallet address to receive USDC on Solana." },
      { status: 400 }
    );
  }
  if (chainRaw === "ethereum" && !isValidEthAddress(destinationAddress)) {
    return NextResponse.json(
      { error: "Connect or enter a valid Ethereum (0x...) wallet address to receive USDC on Ethereum." },
      { status: 400 }
    );
  }

  try {
    const result = await claimUserRewards({
      userId: user.id,
      chain: chainRaw,
      destinationAddress,
      poolId: body.poolId?.trim() || undefined,
    });

    return NextResponse.json({
      ok: true,
      claimedMicroUsdc: result.claimedMicroUsdc.toString(),
      earningCount: result.earningCount,
      chain: result.chain,
      destinationAddress: result.destinationAddress,
      txHash: result.txHash,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Claim failed.";
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
