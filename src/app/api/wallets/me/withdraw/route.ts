import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getAuthedDbUser } from "@/lib/auth-user";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";
import { MICRO_USDC_PER_USDC, parseUsdcToMicro } from "@/lib/format";
import {
  isValidEthAddress,
  isValidPayoutChain,
  isValidSolanaAddress,
  MIN_CLAIM_ETH_MICRO_USDC,
} from "@/lib/prize-pools/config";

const MIN_WITHDRAW_SOLANA_MICRO_USDC = BigInt(10_000); // $0.01 USDC
const MAX_WITHDRAW_MICRO_USDC = BigInt(1_000_000) * MICRO_USDC_PER_USDC;

export async function POST(req: NextRequest) {
  const rl = await checkRateLimit(`wallet-withdraw:${getClientIp(req)}`, 10, 60);
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds);
  }

  const user = await getAuthedDbUser(req.headers.get("authorization"));
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let body: {
    amountUsdc?: unknown;
    chain?: unknown;
    destinationAddress?: unknown;
  };
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }

  const rawAmount = body.amountUsdc;
  const amountMicro =
    typeof rawAmount === "string" || typeof rawAmount === "number"
      ? parseUsdcToMicro(rawAmount, {
          minMicro: MIN_WITHDRAW_SOLANA_MICRO_USDC,
          maxMicro: MAX_WITHDRAW_MICRO_USDC,
        })
      : null;
  if (!amountMicro) {
    return NextResponse.json(
      { error: "Enter a valid USDC amount (minimum $0.01)." },
      { status: 400 }
    );
  }

  const chain = typeof body.chain === "string" ? body.chain.trim().toLowerCase() : "";
  if (!isValidPayoutChain(chain)) {
    return NextResponse.json(
      { error: "chain must be 'solana' or 'ethereum'." },
      { status: 400 }
    );
  }

  if (chain === "ethereum" && amountMicro < MIN_CLAIM_ETH_MICRO_USDC) {
    return NextResponse.json(
      { error: "Minimum Ethereum withdrawal is $10.00 USDC." },
      { status: 400 }
    );
  }

  const rawDest =
    typeof body.destinationAddress === "string" ? body.destinationAddress.trim() : "";
  const destinationAddress = chain === "ethereum" ? rawDest.toLowerCase() : rawDest;

  if (chain === "solana" && !isValidSolanaAddress(destinationAddress)) {
    return NextResponse.json(
      { error: "Enter a valid Solana wallet address." },
      { status: 400 }
    );
  }
  if (chain === "ethereum" && !isValidEthAddress(destinationAddress)) {
    return NextResponse.json(
      { error: "Enter a valid Ethereum (0x...) wallet address." },
      { status: 400 }
    );
  }

  try {
    const result = await prisma.$transaction(async (tx) => {
      const dec = await tx.user.updateMany({
        where: {
          id: user.id,
          commentEarningsMicroUsdc: { gte: amountMicro },
        },
        data: {
          commentEarningsMicroUsdc: { decrement: amountMicro },
        },
      });
      if (dec.count === 0) {
        return null;
      }

      const withdrawal = await tx.userWithdrawalRequest.create({
        data: {
          userId: user.id,
          amountMicroUsdc: amountMicro,
          chain,
          destinationAddress,
          status: "pending",
        },
      });

      await tx.userWalletLedger.create({
        data: {
          userId: user.id,
          wallet: "comment_earnings",
          kind: "withdrawal_requested",
          amountMicroUsdc: -amountMicro,
          chain,
          note: `Withdrawal requested to ${destinationAddress.slice(0, 8)}… (${chain === "solana" ? "SOL" : "ETH"})`,
        },
      });

      return withdrawal;
    });

    if (!result) {
      return NextResponse.json(
        { error: "Amount exceeds your withdrawable Comment Earnings balance." },
        { status: 400 }
      );
    }

    return NextResponse.json({
      ok: true,
      withdrawal: {
        id: result.id,
        amountMicroUsdc: result.amountMicroUsdc.toString(),
        chain: result.chain,
        destinationAddress: result.destinationAddress,
        status: result.status,
        createdAt: result.createdAt.toISOString(),
      },
    });
  } catch (err) {
    console.error("[api/wallets/me/withdraw] error:", err);
    return NextResponse.json({ error: "Withdrawal request failed." }, { status: 500 });
  }
}
