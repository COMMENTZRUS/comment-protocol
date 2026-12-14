import { Prisma } from "@prisma/client";

export type WalletBucket = "comment_earnings" | "reputation" | "tip_jar";

export function resolveTipDestination(raw?: string | null): WalletBucket {
  if (raw === "reputation" || raw === "tip_jar") {
    return raw;
  }
  return "comment_earnings";
}

export class TipJarError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = "TipJarError";
    this.status = status;
  }
}

export interface TipJarTransferInput {
  senderId: string;
  senderLabel: string;
  recipientId: string;
  recipientLabel: string;
  amountMicroUsdc: bigint;
  commentId?: string | null;
}

export interface TipJarTransferResult {
  destination: WalletBucket;
  senderTipJarMicroUsdc: bigint;
  recipientUsername: string | null;
}

/**
 * Atomically debits the sender's Tip Jar (`tipJarMicroUsdc`), re-reads the recipient's live
 * `tipDestination` inside the transaction, credits the recipient's chosen bucket, and records
 * paired `UserWalletLedger` entries.
 */
export async function transferFromTipJar(
  tx: Prisma.TransactionClient,
  input: TipJarTransferInput
): Promise<TipJarTransferResult> {
  if (input.senderId === input.recipientId) {
    throw new TipJarError("You cannot tip yourself.", 400);
  }
  if (input.amountMicroUsdc < BigInt(10_000)) {
    throw new TipJarError("Minimum tip is $0.01 USDC.", 400);
  }

  const freshRecipient = await tx.user.findUnique({
    where: { id: input.recipientId },
    select: { id: true, username: true, tipDestination: true },
  });
  if (!freshRecipient) {
    throw new TipJarError("Recipient account was not found.", 404);
  }

  const debited = await tx.user.updateMany({
    where: {
      id: input.senderId,
      tipJarMicroUsdc: { gte: input.amountMicroUsdc },
    },
    data: {
      tipJarMicroUsdc: { decrement: input.amountMicroUsdc },
    },
  });
  if (debited.count === 0) {
    throw new TipJarError(
      "Insufficient Tip Jar balance. Fund your Tip Jar on your profile page to send USDC tips.",
      400
    );
  }

  const destination = resolveTipDestination(freshRecipient.tipDestination);
  await tx.user.update({
    where: { id: freshRecipient.id },
    data:
      destination === "reputation"
        ? { reputationMicroUsdc: { increment: input.amountMicroUsdc } }
        : destination === "tip_jar"
          ? { tipJarMicroUsdc: { increment: input.amountMicroUsdc } }
          : { commentEarningsMicroUsdc: { increment: input.amountMicroUsdc } },
  });

  const commentSuffix = input.commentId ? ` (comment ${input.commentId.slice(0, 8)})` : "";

  await tx.userWalletLedger.createMany({
    data: [
      {
        userId: input.senderId,
        wallet: "tip_jar",
        kind: "tip_sent",
        amountMicroUsdc: -input.amountMicroUsdc,
        note: `Tipped ${input.recipientLabel}${commentSuffix}`,
      },
      {
        userId: freshRecipient.id,
        wallet: destination,
        kind: "tip_received",
        amountMicroUsdc: input.amountMicroUsdc,
        note: `Tip received from ${input.senderLabel}${commentSuffix}`,
      },
    ],
  });

  const refreshedSender = await tx.user.findUnique({
    where: { id: input.senderId },
    select: { tipJarMicroUsdc: true },
  });

  return {
    destination,
    senderTipJarMicroUsdc: refreshedSender?.tipJarMicroUsdc ?? BigInt(0),
    recipientUsername: freshRecipient.username,
  };
}
