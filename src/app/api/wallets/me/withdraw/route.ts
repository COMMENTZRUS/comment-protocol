import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import {
  extensionBearerRejectedResponse,
  getAuthedPrivyUser,
  isExtensionBearerRejected,
} from "@/lib/auth-user";
import { parseJsonObject } from "@/lib/api-helpers";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";
import { MICRO_USDC_PER_USDC, parseUsdcToMicro } from "@/lib/format";
import {
  getEthFeeAddress,
  getEthPrizeTreasuryAddress,
  getSolanaFeeAddress,
  getSolanaPrizeTreasuryAddress,
  isValidEthAddress,
  isValidPayoutChain,
  isValidSolanaAddress,
} from "@/lib/prize-pools/config";
import {
  checkSolanaUsdcAtaExists,
  isDeterministicPreBroadcastError,
  sendEthUsdcFromPrivyServerWallet,
  sendSolanaUsdcFromPrivyServerWallet,
  UnconfirmedBroadcastError,
} from "@/lib/privy-server-wallets";
import {
  getPrivyUserEthWallets,
  verifyPrivyUserOwnsSolanaWallet,
} from "@/lib/privy";
import {
  firstPartyCorsHeaders,
  firstPartyCorsPreflight,
  withFirstPartyCors,
} from "@/lib/protocol/cors";
import { redactRpcError } from "@/lib/protocol/rpc";

export const dynamic = "force-dynamic";

const MAX_WITHDRAW_MICRO_USDC = BigInt(1_000_000) * MICRO_USDC_PER_USDC;
/** Minimum withdrawal thresholds preventing SOL ATA rent & ETH L1 gas drain loops (C-V4-02). */
const MIN_WITHDRAW_SOLANA_MICRO_USDC = BigInt(5_000_000); // $5.00 USDC
const MIN_WITHDRAW_ETH_MICRO_USDC = BigInt(25_000_000); // $25.00 USDC

export async function OPTIONS(req: NextRequest) {
  return firstPartyCorsPreflight(req);
}

/**
 * POST /api/wallets/me/withdraw
 * Withdraws USDC strictly from Comment Earnings (`commentEarningsMicroUsdc`) ONLY and
 * immediately settles on-chain via the Privy Solana or Ethereum Server Wallet.
 * Reputation Wallet (permanent) and Tip Jar (tipping-only) can never be withdrawn.
 */
export async function POST(req: NextRequest) {
  const origin = req.headers.get("origin");
  const corsHeaders = firstPartyCorsHeaders(origin);
  const respond = (payload: unknown, status = 200) => {
    const res = NextResponse.json(payload, { status });
    res.headers.set("Cache-Control", "private, no-store");
    return withFirstPartyCors(res, origin);
  };

  const rl = await checkRateLimit(`wallet-withdraw:${getClientIp(req)}`, 10, 60, {
    failClosed: true,
  });
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds, corsHeaders);
  }

  const authHeader = req.headers.get("authorization");
  if (isExtensionBearerRejected(authHeader)) {
    return extensionBearerRejectedResponse(corsHeaders);
  }

  const user = await getAuthedPrivyUser(authHeader);
  if (!user) {
    return respond({ error: "Unauthorized" }, 401);
  }

  const body = await parseJsonObject(req);
  if (!body) {
    return respond({ error: "Invalid JSON body." }, 400);
  }

  const chain = typeof body.chain === "string" ? body.chain.trim().toLowerCase() : "";
  if (!isValidPayoutChain(chain)) {
    return respond({ error: "chain must be 'solana' or 'ethereum'." }, 400);
  }

  const minMicro =
    chain === "ethereum" ? MIN_WITHDRAW_ETH_MICRO_USDC : MIN_WITHDRAW_SOLANA_MICRO_USDC;

  const rawAmount = body.amountUsdc;
  const amountMicro =
    typeof rawAmount === "string" || typeof rawAmount === "number"
      ? parseUsdcToMicro(rawAmount, {
          minMicro: BigInt(10_000),
          maxMicro: MAX_WITHDRAW_MICRO_USDC,
        })
      : null;

  if (!amountMicro) {
    return respond({ error: "Enter a valid USDC amount." }, 400);
  }

  if (amountMicro < minMicro) {
    return respond(
      {
        error:
          chain === "ethereum"
            ? "Minimum Ethereum withdrawal is $25.00 USDC."
            : "Minimum Solana withdrawal is $5.00 USDC.",
      },
      400
    );
  }

  const rawDest =
    typeof body.destinationAddress === "string" ? body.destinationAddress.trim() : "";
  const destinationAddress = chain === "ethereum" ? rawDest.toLowerCase() : rawDest;

  if (chain === "solana" && !isValidSolanaAddress(destinationAddress)) {
    return respond({ error: "Enter a valid Solana wallet address." }, 400);
  }
  if (chain === "ethereum" && !isValidEthAddress(destinationAddress)) {
    return respond({ error: "Enter a valid Ethereum (0x...) wallet address." }, 400);
  }

  // Reject protocol treasury and revenue fee addresses (C-V4-02)
  if (chain === "solana") {
    const blockedSol = new Set(
      [getSolanaPrizeTreasuryAddress(), getSolanaFeeAddress()].filter(Boolean)
    );
    if (blockedSol.has(destinationAddress)) {
      return respond(
        { error: "Withdrawals cannot target protocol treasury or fee addresses." },
        400
      );
    }
  } else {
    const blockedEth = new Set(
      [getEthPrizeTreasuryAddress(), getEthFeeAddress()]
        .filter(Boolean)
        .map((a) => a.toLowerCase())
    );
    if (blockedEth.has(destinationAddress)) {
      return respond(
        { error: "Withdrawals cannot target protocol treasury or fee addresses." },
        400
      );
    }
  }

  // Require destinationAddress to match a Privy-verified wallet linked to caller (C-V4-02)
  if (chain === "solana") {
    const ownsSol = await verifyPrivyUserOwnsSolanaWallet(
      user.privyDid,
      destinationAddress,
      true
    );
    if (!ownsSol) {
      return respond(
        {
          error:
            "Destination Solana wallet must be linked and verified on your Privy account.",
        },
        403
      );
    }

    // Verify recipient USDC ATA already exists so server SOL rent cannot be farmed (C-V4-02)
    const ataCheck = await checkSolanaUsdcAtaExists(destinationAddress);
    if (!ataCheck.ok) {
      return respond({ error: redactRpcError(ataCheck.error) }, 503);
    }
    if (!ataCheck.exists) {
      return respond(
        {
          error:
            "Your linked Solana wallet does not have an initialized USDC token account yet. Receive or hold USDC in that wallet first before withdrawing.",
        },
        400
      );
    }
  } else {
    const ethWallets = await getPrivyUserEthWallets(user.privyDid, true);
    const ownsEth = ethWallets.some((w) => w.toLowerCase() === destinationAddress);
    if (!ownsEth) {
      return respond(
        {
          error:
            "Destination Ethereum wallet must be linked and verified on your Privy account.",
        },
        403
      );
    }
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
    console.error("[api/wallets/me/withdraw] debit error:", redactRpcError(err));
    return respond({ error: "Withdrawal request failed." }, 500);
  }

  if (!created) {
    return respond(
      {
        error:
          "Insufficient Comment Earnings balance. Only Comment Earnings can be withdrawn.",
      },
      400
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
            requireExistingAta: true,
          })
        : await sendEthUsdcFromPrivyServerWallet({
            destinationAddress,
            amountMicroUsdc: amountMicro,
            idempotencyKey: `withdraw:${created.withdrawalId}`,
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

    return respond({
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
    });
  } catch (err) {
    // Unconfirmed broadcast or ambiguous transport timeout: NEVER auto-refund! (C-V4-01)
    if (err instanceof UnconfirmedBroadcastError) {
      const broadcastHash = err.txHash;
      const lvbhTag =
        typeof err.lastValidBlockHeight === "number" && err.lastValidBlockHeight > 0
          ? ` (lvbh:${err.lastValidBlockHeight})`
          : "";
      console.warn("[api/wallets/me/withdraw] unconfirmed broadcast awaiting reconciliation:", {
        withdrawalId: created.withdrawalId,
        chain,
        txHash: broadcastHash,
        lastValidBlockHeight: err.lastValidBlockHeight,
        error: redactRpcError(err),
      });

      if (broadcastHash) {
        try {
          await prisma.$transaction([
            prisma.userWithdrawalRequest.updateMany({
              where: {
                id: created.withdrawalId,
                status: "processing",
                payoutTxHash: null,
              },
              data: { payoutTxHash: broadcastHash },
            }),
            prisma.userWalletLedger.update({
              where: { id: created.ledgerId },
              data: {
                txHash: broadcastHash,
                note: `Awaiting confirmation${lvbhTag} to ${destinationAddress.slice(0, 8)}… (${chain === "solana" ? "SOL" : "ETH"})`,
              },
            }),
          ]);
        } catch (persistErr) {
          console.error(
            "[api/wallets/me/withdraw] failed to persist unconfirmed txHash:",
            redactRpcError(persistErr)
          );
        }
      }

      return respond(
        {
          ok: true,
          pending: true,
          message:
            "Your payout was broadcast and is awaiting on-chain confirmation. It will reconcile automatically.",
          withdrawal: {
            id: created.withdrawalId,
            amountMicroUsdc: amountMicro.toString(),
            chain,
            destinationAddress,
            status: "processing",
            payoutTxHash: broadcastHash,
            createdAt: created.createdAt.toISOString(),
          },
        },
        202
      );
    }

    // ONLY auto-refund on deterministic pre-broadcast errors (or confirmed on-chain revert)
    // when no txHash was returned (prevents double payout!).
    if (!txHash && isDeterministicPreBroadcastError(err)) {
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
              note: "Withdrawal refunded after deterministic pre-broadcast payout error",
            },
          });
        });
      } catch (refundErr) {
        console.error("[api/wallets/me/withdraw] refund error:", redactRpcError(refundErr));
      }
      const safeErr = redactRpcError(err);
      const message =
        safeErr.length < 220
          ? safeErr
          : "On-chain USDC payout failed before broadcast; your Comment Earnings balance was refunded.";
      return respond({ error: message }, 502);
    }

    // Non-deterministic error without confirmed pre-broadcast rejection: keep "processing" and NEVER auto-refund!
    if (!txHash) {
      console.error("[api/wallets/me/withdraw] ambiguous payout error (held for reconciliation):", {
        withdrawalId: created.withdrawalId,
        chain,
        error: redactRpcError(err),
      });
      return respond(
        {
          ok: true,
          pending: true,
          message:
            "Your payout status is awaiting on-chain verification and will reconcile automatically.",
          withdrawal: {
            id: created.withdrawalId,
            amountMicroUsdc: amountMicro.toString(),
            chain,
            destinationAddress,
            status: "processing",
            payoutTxHash: null,
            createdAt: created.createdAt.toISOString(),
          },
        },
        202
      );
    }

    // On-chain tx succeeded, only DB finalization failed — NEVER refund!
    console.error("[api/wallets/me/withdraw] post-payout DB update failed:", {
      withdrawalId: created.withdrawalId,
      txHash,
      error: redactRpcError(err),
    });
    return respond({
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
    });
  }
}

/**
 * DELETE /api/wallets/me/withdraw?id=<withdrawalId>
 * Allows a user to cancel any legacy `pending` withdrawal request and refund Comment Earnings.
 */
export async function DELETE(req: NextRequest) {
  const origin = req.headers.get("origin");
  const corsHeaders = firstPartyCorsHeaders(origin);
  const respond = (payload: unknown, status = 200) => {
    const res = NextResponse.json(payload, { status });
    res.headers.set("Cache-Control", "private, no-store");
    return withFirstPartyCors(res, origin);
  };

  const rl = await checkRateLimit(`wallet-withdraw-delete:${getClientIp(req)}`, 10, 60, {
    failClosed: true,
  });
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds, corsHeaders);
  }

  const authHeader = req.headers.get("authorization");
  if (isExtensionBearerRejected(authHeader)) {
    return extensionBearerRejectedResponse(corsHeaders);
  }

  const user = await getAuthedPrivyUser(authHeader);
  if (!user) {
    return respond({ error: "Unauthorized" }, 401);
  }

  const id = req.nextUrl.searchParams.get("id")?.trim() || "";
  if (!id) {
    return respond({ error: "Missing withdrawal id." }, 400);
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
    return respond({ error: "Pending withdrawal request not found." }, 404);
  }

  return respond({
    ok: true,
    refundedMicroUsdc: refunded.amountMicroUsdc.toString(),
  });
}
