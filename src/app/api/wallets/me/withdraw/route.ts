import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getAuthedDbUser } from "@/lib/auth-user";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";
import {
  isValidEthAddress,
  isValidPayoutChain,
  isValidSolanaAddress,
} from "@/lib/prize-pools/config";

function parseUsdcToMicro(raw: unknown): bigint | null {
  const num = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw.trim()) : NaN;
  if (!Number.isFinite(num) || num < 0.01 || num > 1_000_000) return null;
  const micro = Math.round(num * 1_000_000);
  if (!Number.isSafeInteger(micro) || micro < 10_000) return null;
  return BigInt(micro);
}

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

  const amountMicro = parseUsdcToMicro(body.amountUsdc);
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
