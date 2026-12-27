import {
  Connection,
  PublicKey,
  SystemProgram,
  Transaction,
} from "@solana/web3.js";
import {
  createAssociatedTokenAccountIdempotentInstruction,
  createTransferInstruction,
  getAssociatedTokenAddressSync,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import bs58 from "bs58";
import { prisma } from "@/lib/prisma";
import { defaultRpcUrl } from "@/lib/protocol/rpc";
import { prependPriorityFeeInstructions } from "@/lib/protocol/solana-priority-fee";
import { getAppPolicy } from "@/lib/protocol/app-policy";
import { isValidSolanaPubkey } from "@/lib/protocol/signature";

export const USDC_MINT_MAINNET = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

export type TipMint = "SOL" | "USDC";

export class TipError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = "TipError";
    this.status = status;
  }
}

export function isValidSolanaSignature(sig: string): boolean {
  try {
    return bs58.decode(sig).length === 64;
  } catch {
    return false;
  }
}

/** Exact decimal-string to base-unit BigInt conversion (avoids IEEE-754 float precision bugs). */
export function decimalToBaseUnits(amount: number | string, decimals: number): bigint {
  let str: string;
  if (typeof amount === "number") {
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new TipError("Invalid amount", 400);
    }
    str = amount.toFixed(decimals);
  } else {
    str = amount.trim();
  }
  if (!/^\d+(?:\.\d+)?$/.test(str)) {
    throw new TipError("Invalid amount", 400);
  }
  const [wholePart, fracPart = ""] = str.split(".");
  const paddedFrac = fracPart.slice(0, decimals).padEnd(decimals, "0");
  const scale = BigInt(10) ** BigInt(decimals);
  return BigInt(wholePart) * scale + BigInt(paddedFrac || "0");
}

export type CommentTipInfo = {
  commentId: string;
  appId: string;
  recipientWallet: string;
  tippingEnabled: boolean;
  tipFeeBps: number;
  treasuryWallet: string | null;
  supportedMints: TipMint[];
  tipCount: number;
  totalSolLamports: string;
  totalUsdcMicro: string;
};

async function resolveTreasuryWallet(appId: string): Promise<string | null> {
  const policy = await getAppPolicy(appId);
  const wallet = policy?.treasuryWallet ?? null;
  if (!wallet || !isValidSolanaPubkey(wallet)) return null;
  return wallet;
}

export async function getCommentTipInfo(commentId: string): Promise<CommentTipInfo | null> {
  const comment = await prisma.protocolComment.findUnique({
    where: { id: commentId, hidden: false },
    select: {
      id: true,
      appId: true,
      authorWallet: true,
      user: { select: { walletAddress: true } },
      app: true,
    },
  });
  if (!comment) return null;

  // M-13: Route tips to the commenter's canonical `user.walletAddress` instead of an
  // ephemeral delegated session key (`authorWallet`), preventing stranded SOL/USDC tips.
  const canonicalWallet = comment.user?.walletAddress?.trim() || null;
  const recipientWallet =
    canonicalWallet && isValidSolanaPubkey(canonicalWallet)
      ? canonicalWallet
      : comment.authorWallet;

  const tips = await prisma.protocolCommentTip.findMany({
    where: { commentId },
    select: { amountLamports: true, amountMicroUsdc: true, mint: true },
  });

  let totalSol = BigInt(0);
  let totalUsdc = BigInt(0);
  for (const t of tips) {
    if (t.mint === "USDC" && t.amountMicroUsdc) totalUsdc += t.amountMicroUsdc;
    else if (t.amountLamports) totalSol += t.amountLamports;
  }

  const treasuryWallet = await resolveTreasuryWallet(comment.appId);

  return {
    commentId: comment.id,
    appId: comment.appId,
    recipientWallet,
    tippingEnabled: comment.app.tippingEnabled,
    tipFeeBps: comment.app.tipFeeBps,
    treasuryWallet,
    supportedMints: ["SOL", "USDC"],
    tipCount: tips.length,
    totalSolLamports: totalSol.toString(),
    totalUsdcMicro: totalUsdc.toString(),
  };
}

function splitAmount(total: bigint, feeBps: number): { recipient: bigint; fee: bigint } {
  if (feeBps <= 0) return { recipient: total, fee: BigInt(0) };
  const clampedBps = Math.min(feeBps, 10000);
  const fee = (total * BigInt(clampedBps)) / BigInt(10000);
  return { recipient: total - fee, fee };
}

export async function prepareCommentTipTransaction(input: {
  commentId: string;
  fromWallet: string;
  mint: TipMint;
  amount: number;
}): Promise<{ transaction: string; mint: TipMint; recipientWallet: string; feeBps: number }> {
  const info = await getCommentTipInfo(input.commentId);
  if (!info) throw new TipError("Comment not found", 404);
  if (!info.tippingEnabled) throw new TipError("Tipping disabled for this app", 400);

  const connection = new Connection(defaultRpcUrl(), "confirmed");
  const from = new PublicKey(input.fromWallet);
  const to = new PublicKey(info.recipientWallet);
  const effectiveFeeBps = info.treasuryWallet && info.tipFeeBps > 0 ? info.tipFeeBps : 0;
  const treasury = effectiveFeeBps > 0 && info.treasuryWallet ? new PublicKey(info.treasuryWallet) : null;
  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");

  const tx = new Transaction({ feePayer: from, blockhash, lastValidBlockHeight });

  if (input.mint === "SOL") {
    const lamports = decimalToBaseUnits(input.amount, 9);
    if (lamports < BigInt(5000)) throw new TipError("Minimum tip is 0.000005 SOL", 400);
    if (lamports > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new TipError("Tip amount exceeds maximum", 400);
    }
    const { recipient, fee } = splitAmount(lamports, effectiveFeeBps);
    if (fee > BigInt(0) && treasury) {
      tx.add(SystemProgram.transfer({ fromPubkey: from, toPubkey: treasury, lamports: fee }));
    }
    tx.add(
      SystemProgram.transfer({
        fromPubkey: from,
        toPubkey: to,
        lamports: recipient,
      }),
    );
  } else {
    const micro = decimalToBaseUnits(input.amount, 6);
    if (micro < BigInt(1)) throw new TipError("Minimum tip is 0.000001 USDC", 400);
    const { recipient, fee } = splitAmount(micro, effectiveFeeBps);
    const mint = new PublicKey(USDC_MINT_MAINNET);
    const fromAta = getAssociatedTokenAddressSync(mint, from, true);
    const toAta = getAssociatedTokenAddressSync(mint, to, true);
    if (fee > BigInt(0) && treasury) {
      const treasuryAta = getAssociatedTokenAddressSync(mint, treasury, true);
      tx.add(
        createAssociatedTokenAccountIdempotentInstruction(from, treasuryAta, treasury, mint),
        createTransferInstruction(fromAta, treasuryAta, from, fee, [], TOKEN_PROGRAM_ID),
      );
    }
    tx.add(
      createAssociatedTokenAccountIdempotentInstruction(from, toAta, to, mint),
      createTransferInstruction(fromAta, toAta, from, recipient, [], TOKEN_PROGRAM_ID),
    );
  }

  await prependPriorityFeeInstructions(tx, {
    rpcUrl: connection.rpcEndpoint,
    feePayer: from,
    computeUnitLimit: input.mint === "USDC" ? 120_000 : 50_000,
  });

  return {
    transaction: tx.serialize({ requireAllSignatures: false }).toString("base64"),
    mint: input.mint,
    recipientWallet: info.recipientWallet,
    feeBps: effectiveFeeBps,
  };
}

export async function confirmCommentTip(input: {
  commentId: string;
  fromWallet: string;
  mint: TipMint;
  amount: number;
  txSignature: string;
  fromUserId?: string | null;
}): Promise<{ id: string }> {
  if (!isValidSolanaSignature(input.txSignature)) {
    throw new TipError("Invalid txSignature", 400);
  }

  const info = await getCommentTipInfo(input.commentId);
  if (!info) throw new TipError("Comment not found", 404);
  if (!info.tippingEnabled) throw new TipError("Tipping disabled for this app", 400);

  const existing = await prisma.protocolCommentTip.findUnique({
    where: { txSignature: input.txSignature },
  });
  if (existing) {
    if (existing.commentId === input.commentId && existing.fromWallet === input.fromWallet) {
      return { id: existing.id };
    }
    throw new TipError("Transaction signature already recorded", 409);
  }

  const effectiveFeeBps = info.treasuryWallet && info.tipFeeBps > 0 ? info.tipFeeBps : 0;
  const lamports = input.mint === "SOL" ? decimalToBaseUnits(input.amount, 9) : null;
  const microUsdc = input.mint === "USDC" ? decimalToBaseUnits(input.amount, 6) : null;

  if (input.mint === "SOL" && (lamports === null || lamports < BigInt(5000))) {
    throw new TipError("Minimum tip is 0.000005 SOL", 400);
  }
  if (input.mint === "USDC" && (microUsdc === null || microUsdc < BigInt(1))) {
    throw new TipError("Minimum tip is 0.000001 USDC", 400);
  }

  const connection = new Connection(defaultRpcUrl(), "finalized");
  const tx = await connection.getParsedTransaction(input.txSignature, {
    commitment: "finalized",
    maxSupportedTransactionVersion: 0,
  });

  if (!tx || !tx.meta || tx.meta.err !== null) {
    throw new TipError("Tip transaction not finalized or failed on-chain", 400);
  }

  const accountKeys = tx.transaction.message.accountKeys;
  const signerMatches = accountKeys.some(
    (k) => k.signer && k.pubkey.toBase58() === input.fromWallet,
  );
  if (!signerMatches) {
    throw new TipError("Transaction signer does not match fromWallet", 400);
  }

  if (input.mint === "SOL") {
    const { recipient: expectedRecipient, fee: expectedFee } = splitAmount(
      lamports!,
      effectiveFeeBps,
    );
    const recipientIdx = accountKeys.findIndex(
      (k) => k.pubkey.toBase58() === info.recipientWallet,
    );
    if (recipientIdx < 0) {
      throw new TipError("Recipient wallet not found in transaction", 400);
    }
    const preBal = BigInt(tx.meta.preBalances[recipientIdx] ?? 0);
    const postBal = BigInt(tx.meta.postBalances[recipientIdx] ?? 0);
    const delta = postBal - preBal;

    // M-13: Verify the treasury fee leg balance delta whenever `effectiveFeeBps > 0`.
    if (effectiveFeeBps > 0 && expectedFee > BigInt(0) && info.treasuryWallet) {
      if (info.treasuryWallet === info.recipientWallet) {
        if (delta < expectedRecipient + expectedFee) {
          throw new TipError("On-chain SOL transfer and treasury fee could not be verified", 400);
        }
      } else {
        if (delta < expectedRecipient) {
          throw new TipError("On-chain SOL transfer could not be verified", 400);
        }
        const treasuryIdx = accountKeys.findIndex(
          (k) => k.pubkey.toBase58() === info.treasuryWallet,
        );
        if (treasuryIdx < 0) {
          throw new TipError("Treasury fee wallet not found in transaction", 400);
        }
        const preTreasury = BigInt(tx.meta.preBalances[treasuryIdx] ?? 0);
        const postTreasury = BigInt(tx.meta.postBalances[treasuryIdx] ?? 0);
        if (postTreasury - preTreasury < expectedFee) {
          throw new TipError("On-chain SOL treasury fee transfer could not be verified", 400);
        }
      }
    } else if (delta < expectedRecipient) {
      throw new TipError("On-chain SOL transfer could not be verified", 400);
    }
  } else {
    const { recipient: expectedRecipient, fee: expectedFee } = splitAmount(
      microUsdc!,
      effectiveFeeBps,
    );
    const sumUsdcDelta = (owner: string): bigint => {
      let preTotal = BigInt(0);
      for (const b of tx.meta?.preTokenBalances ?? []) {
        if (b.mint === USDC_MINT_MAINNET && b.owner === owner) {
          preTotal += BigInt(b.uiTokenAmount.amount);
        }
      }
      let postTotal = BigInt(0);
      for (const b of tx.meta?.postTokenBalances ?? []) {
        if (b.mint === USDC_MINT_MAINNET && b.owner === owner) {
          postTotal += BigInt(b.uiTokenAmount.amount);
        }
      }
      return postTotal - preTotal;
    };

    const delta = sumUsdcDelta(info.recipientWallet);
    if (effectiveFeeBps > 0 && expectedFee > BigInt(0) && info.treasuryWallet) {
      if (info.treasuryWallet === info.recipientWallet) {
        if (delta < expectedRecipient + expectedFee) {
          throw new TipError("On-chain USDC transfer and treasury fee could not be verified", 400);
        }
      } else {
        if (delta < expectedRecipient) {
          throw new TipError("On-chain USDC transfer could not be verified", 400);
        }
        const treasuryDelta = sumUsdcDelta(info.treasuryWallet);
        if (treasuryDelta < expectedFee) {
          throw new TipError("On-chain USDC treasury fee transfer could not be verified", 400);
        }
      }
    } else if (delta < expectedRecipient) {
      throw new TipError("On-chain USDC transfer could not be verified", 400);
    }
  }

  try {
    const row = await prisma.protocolCommentTip.create({
      data: {
        appId: info.appId,
        commentId: input.commentId,
        fromWallet: input.fromWallet,
        toWallet: info.recipientWallet,
        fromUserId: input.fromUserId ?? null,
        mint: input.mint,
        amountLamports: lamports,
        amountMicroUsdc: microUsdc,
        txSignature: input.txSignature,
        appFeeBps: effectiveFeeBps,
      },
    });
    return { id: row.id };
  } catch (err) {
    if ((err as { code?: string })?.code === "P2002") {
      const dupe = await prisma.protocolCommentTip.findUnique({
        where: { txSignature: input.txSignature },
      });
      if (dupe && dupe.commentId === input.commentId && dupe.fromWallet === input.fromWallet) {
        return { id: dupe.id };
      }
      throw new TipError("Transaction signature already recorded", 409);
    }
    throw err;
  }
}
