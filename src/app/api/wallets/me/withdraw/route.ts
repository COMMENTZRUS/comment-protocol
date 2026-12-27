import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getAuthedDbUser } from "@/lib/auth-user";
import { parseJsonObject } from "@/lib/api-helpers";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";
import { MICRO_USDC_PER_USDC, parseUsdcToMicro } from "@/lib/format";
import {
  isValidEthAddress,
  isValidPayoutChain,
  isValidSolanaAddress,
  MIN_CLAIM_ETH_MICRO_USDC,
  MIN_CLAIM_SOLANA_MICRO_USDC,
} from "@/lib/prize-pools/config";
import {
  sendEthUsdcFromPrivyServerWallet,
  sendSolanaUsdcFromPrivyServerWallet,
} from "@/lib/privy-server-wallets";
import { v1CorsHeaders, v1CorsPreflight, withV1Cors } from "@/lib/protocol/cors";

export const dynamic = "force-dynamic";

const MAX_WITHDRAW_MICRO_USDC = BigInt(1_000_000) * MICRO_USDC_PER_USDC;

export async function OPTIONS(req: NextRequest) {
  return v1CorsPreflight(req);
}

/**
 * POST /api/wallets/me/withdraw
 * Withdraws USDC strictly from Comment Earnings (`commentEarningsMicroUsdc`) ONLY and
 * immediately settles on-chain via the Privy Solana or Ethereum Server Wallet.
 * Reputation Wallet (permanent) and Tip Jar (tipping-only) can never be withdrawn.
 */
export async function POST(req: NextRequest) {
  const origin = req.headers.get("origin");
  const corsHeaders = v1CorsHeaders(origin);

  const rl = await checkRateLimit(`wallet-withdraw:${getClientIp(req)}`, 10, 60);
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds, corsHeaders);
  }

  const user = await getAuthedDbUser(req.headers.get("authorization"));
  if (!user) {
    return withV1Cors(NextResponse.json({ error: "Unauthorized" }, { status: 401 }), origin);
  }

  const body = await parseJsonObject(req);
  if (!body) {
    return withV1Cors(NextResponse.json({ error: "Invalid JSON body." }, { status: 400 }), origin);
  }

  const chain = typeof body.chain === "string" ? body.chain.trim().toLowerCase() : "";
  if (!isValidPayoutChain(chain)) {
    return withV1Cors(
      NextResponse.json({ error: "chain must be 'solana' or 'ethereum'." }, { status: 400 }),
      origin
    );
  }

  const minMicro =
    chain === "ethereum" ? MIN_CLAIM_ETH_MICRO_USDC : MIN_CLAIM_SOLANA_MICRO_USDC;

  const rawAmount = body.amountUsdc;
  const amountMicro =
    typeof rawAmount === "string" || typeof rawAmount === "number"
      ? parseUsdcToMicro(rawAmount, {
          minMicro: BigInt(10_000),
          maxMicro: MAX_WITHDRAW_MICRO_USDC,
        })
      : null;

  if (!amountMicro) {
    return withV1Cors(
      NextResponse.json({ error: "Enter a valid USDC amount." }, { status: 400 }),
      origin
    );
  }

  if (amountMicro < minMicro) {
    return withV1Cors(
      NextResponse.json(
        {
          error:
            chain === "ethereum"
              ? "Minimum Ethereum withdrawal is $10.00 USDC."
              : "Minimum Solana withdrawal is $1.00 USDC.",
        },
        { status: 400 }
      ),
      origin
    );
  }

  const rawDest =
    typeof body.destinationAddress === "string" ? body.destinationAddress.trim() : "";
  const destinationAddress = chain === "ethereum" ? rawDest.toLowerCase() : rawDest;

  if (chain === "solana" && !isValidSolanaAddress(destinationAddress)) {
    return withV1Cors(
      NextResponse.json({ error: "Enter a valid Solana wallet address." }, { status: 400 }),
      origin
    );
  }
  if (chain === "ethereum" && !isValidEthAddress(destinationAddress)) {
    return withV1Cors(
      NextResponse.json({ error: "Enter a valid Ethereum (0x...) wallet address." }, { status: 400 }),
      origin
    );
  }

  // Step 1: Atomically lock user, debit Comment Earnings, and record withdrawal request
  let created: {
    withdrawalId: string;
    ledgerId: string;
    createdAt: Date;
  } | null = null;

  try {
    created = await prisma.$transaction(async (tx) => {
      const lockKey = `wallet-withdraw:${user.id}`;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`;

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
          status: "processing",
        },
      });

      const ledger = await tx.userWalletLedger.create({
        data: {
          userId: user.id,
          wallet: "comment_earnings",
          kind: "withdrawal_requested",
          amountMicroUsdc: -amountMicro,
          chain,
          note: `Withdrawing to ${destinationAddress.slice(0, 8)}… (${chain === "solana" ? "SOL" : "ETH"})`,
        },
      });

      return {
        withdrawalId: withdrawal.id,
        ledgerId: ledger.id,
        createdAt: withdrawal.createdAt,
      };
    });
  } catch (err) {
    console.error("[api/wallets/me/withdraw] debit error:", err);
    return withV1Cors(
      NextResponse.json({ error: "Withdrawal request failed." }, { status: 500 }),
      origin
    );
  }

  if (!created) {
    return withV1Cors(
      NextResponse.json(
        { error: "Insufficient Comment Earnings balance. Only Comment Earnings can be withdrawn." },
        { status: 400 }
      ),
      origin
    );
  }

  // Step 2: Execute real on-chain USDC transfer via Privy Server Wallet
  let txHash: string | null = null;
  try {
    txHash =
      chain === "solana"
        ? await sendSolanaUsdcFromPrivyServerWallet({
            destinationOwner: destinationAddress,
            amountMicroUsdc: amountMicro,
          })
        : await sendEthUsdcFromPrivyServerWallet({
            destinationAddress,
            amountMicroUsdc: amountMicro,
          });

    await prisma.$transaction([
      prisma.userWithdrawalRequest.update({
        where: { id: created.withdrawalId },
        data: { status: "completed", payoutTxHash: txHash },
      }),
      prisma.userWalletLedger.update({
        where: { id: created.ledgerId },
        data: {
          txHash,
          note: `Withdrawn to ${destinationAddress.slice(0, 8)}… (${chain === "solana" ? "SOL" : "ETH"})`,
        },
      }),
    ]);

    return withV1Cors(
      NextResponse.json({
        ok: true,
        withdrawal: {
          id: created.withdrawalId,
          amountMicroUsdc: amountMicro.toString(),
          chain,
          destinationAddress,
          status: "completed",
          payoutTxHash: txHash,
          createdAt: created.createdAt.toISOString(),
        },
      }),
      origin
    );
  } catch (err) {
    // Only refund if the on-chain payout itself never produced a txHash (prevents double payout!)
    if (!txHash) {
      try {
        await prisma.$transaction(async (tx) => {
          const updated = await tx.userWithdrawalRequest.updateMany({
            where: {
              id: created.withdrawalId,
              status: "processing",
              payoutTxHash: null,
            },
            data: { status: "rejected" },
          });
          if (updated.count !== 1) return;

          await tx.user.update({
            where: { id: user.id },
            data: { commentEarningsMicroUsdc: { increment: amountMicro } },
          });
          await tx.userWalletLedger.create({
            data: {
              userId: user.id,
              wallet: "comment_earnings",
              kind: "withdrawal_refunded",
              amountMicroUsdc: amountMicro,
              chain,
              note: "Withdrawal refunded after payout error",
            },
          });
        });
      } catch (refundErr) {
        console.error("[api/wallets/me/withdraw] refund error:", refundErr);
      }
      const message =
        err instanceof Error && err.message.length < 220
          ? err.message
          : "On-chain USDC payout failed; your Comment Earnings balance was refunded.";
      return withV1Cors(NextResponse.json({ error: message }, { status: 502 }), origin);
    }

    // On-chain tx succeeded, only DB finalization failed — NEVER refund!
    console.error("[api/wallets/me/withdraw] post-payout DB update failed:", {
      withdrawalId: created.withdrawalId,
      txHash,
      err,
    });
    return withV1Cors(
      NextResponse.json({
        ok: true,
        withdrawal: {
          id: created.withdrawalId,
          amountMicroUsdc: amountMicro.toString(),
          chain,
          destinationAddress,
          status: "completed",
          payoutTxHash: txHash,
          createdAt: created.createdAt.toISOString(),
        },
      }),
      origin
    );
  }
}

/**
 * DELETE /api/wallets/me/withdraw?id=<withdrawalId>
 * Allows a user to cancel any legacy `pending` withdrawal request and refund Comment Earnings.
 */
export async function DELETE(req: NextRequest) {
  const origin = req.headers.get("origin");
  const user = await getAuthedDbUser(req.headers.get("authorization"));
  if (!user) {
    return withV1Cors(NextResponse.json({ error: "Unauthorized" }, { status: 401 }), origin);
  }

  const id = req.nextUrl.searchParams.get("id")?.trim() || "";
  if (!id) {
    return withV1Cors(NextResponse.json({ error: "Missing withdrawal id." }, { status: 400 }), origin);
  }

  const refunded = await prisma.$transaction(async (tx) => {
    const existing = await tx.userWithdrawalRequest.findFirst({
      where: { id, userId: user.id, status: "pending", payoutTxHash: null },
    });
    if (!existing) return null;

    const updated = await tx.userWithdrawalRequest.updateMany({
      where: { id: existing.id, status: "pending", payoutTxHash: null },
      data: { status: "rejected" },
    });
    if (updated.count !== 1) return null;

    await tx.user.update({
      where: { id: user.id },
      data: { commentEarningsMicroUsdc: { increment: existing.amountMicroUsdc } },
    });

    await tx.userWalletLedger.create({
      data: {
        userId: user.id,
        wallet: "comment_earnings",
        kind: "withdrawal_refunded",
        amountMicroUsdc: existing.amountMicroUsdc,
        chain: existing.chain,
        note: "Cancelled pending withdrawal request",
      },
    });

    return existing;
  });

  if (!refunded) {
    return withV1Cors(
      NextResponse.json({ error: "Pending withdrawal request not found." }, { status: 404 }),
      origin
    );
  }

  return withV1Cors(
    NextResponse.json({
      ok: true,
      refundedMicroUsdc: refunded.amountMicroUsdc.toString(),
    }),
    origin
  );
}
