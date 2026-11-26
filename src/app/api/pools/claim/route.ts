import { NextRequest, NextResponse } from "next/server";
import { getAuthedDbUser } from "@/lib/auth-user";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";
import {
  isValidEthAddress,
  isValidPayoutChain,
  isValidSolanaAddress,
} from "@/lib/prize-pools/config";
import { ClaimUserError, claimUserRewards } from "@/lib/prize-pools/service";

export async function POST(req: NextRequest) {
  const ipRl = await checkRateLimit(`pool-claim:${getClientIp(req)}`, 10, 60);
  if (!ipRl.allowed) {
    return rateLimitResponse(ipRl.retryAfterSeconds);
  }

  const user = await getAuthedDbUser(req.headers.get("authorization"));
  if (!user) {
    return NextResponse.json(
      { error: "Sign in required to claim USDC rewards." },
      { status: 401 }
    );
  }

  const userRl = await checkRateLimit(`pool-claim:user:${user.id}`, 5, 60);
  if (!userRl.allowed) {
    return rateLimitResponse(userRl.retryAfterSeconds);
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

  const chainRaw = (
    typeof body.chain === "string"
      ? body.chain
      : user.preferredPayoutChain ?? "solana"
  )
    .trim()
    .toLowerCase();
  if (!isValidPayoutChain(chainRaw)) {
    return NextResponse.json(
      { error: "chain must be 'solana' or 'ethereum'." },
      { status: 400 }
    );
  }

  // Strictly restrict payouts to the authenticated user's verified linked wallet (PB-09 / WA-10)
  const verifiedWallet = (
    chainRaw === "ethereum" ? user.ethWalletAddress : user.walletAddress
  )?.trim();

  if (
    !verifiedWallet ||
    (chainRaw === "solana" && !isValidSolanaAddress(verifiedWallet)) ||
    (chainRaw === "ethereum" && !isValidEthAddress(verifiedWallet))
  ) {
    return NextResponse.json(
      {
        error:
          chainRaw === "ethereum"
            ? "Connect and verify your Ethereum wallet in payout preferences before claiming."
            : "Connect and verify your Solana wallet in payout preferences before claiming.",
      },
      { status: 400 }
    );
  }

  // Reject any client-supplied destinationAddress that does not match the user's verified wallet
  if (
    typeof body.destinationAddress === "string" &&
    body.destinationAddress.trim() !== ""
  ) {
    const supplied = body.destinationAddress.trim();
    const matches =
      chainRaw === "ethereum"
        ? supplied.toLowerCase() === verifiedWallet.toLowerCase()
        : supplied === verifiedWallet;
    if (!matches) {
      return NextResponse.json(
        {
          error:
            "Payout destination address must match your verified linked wallet address.",
        },
        { status: 403 }
      );
    }
  }

  const canonicalDestination =
    chainRaw === "ethereum" ? verifiedWallet.toLowerCase() : verifiedWallet;

  try {
    const result = await claimUserRewards({
      userId: user.id,
      chain: chainRaw,
      destinationAddress: canonicalDestination,
      poolId:
        typeof body.poolId === "string" && body.poolId.trim()
          ? body.poolId.trim()
          : undefined,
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
    if (err instanceof ClaimUserError) {
      return NextResponse.json(
        { error: err.message },
        { status: err.statusCode }
      );
    }
    console.error("[api/pools/claim] unexpected error:", err);
    return NextResponse.json(
      { error: "Unable to process reward claim right now. Please try again later." },
      { status: 500 }
    );
  }
}
