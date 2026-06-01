import {
  Connection,
  PublicKey,
  SystemProgram,
  Transaction,
} from "@solana/web3.js";
import {
  createTransferInstruction,
  getAssociatedTokenAddressSync,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import { prisma } from "@/lib/prisma";
import { defaultRpcUrl } from "@/lib/protocol/rpc";
import { getAppPolicy } from "@/lib/protocol/app-policy";
import { isValidSolanaPubkey } from "@/lib/protocol/signature";

export const USDC_MINT_MAINNET = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

export type TipMint = "SOL" | "USDC";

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
    select: { id: true, appId: true, authorWallet: true, app: true },
  });
  if (!comment) return null;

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
    recipientWallet: comment.authorWallet,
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
  const fee = (total * BigInt(feeBps)) / BigInt(10000);
  return { recipient: total - fee, fee };
}

export async function prepareCommentTipTransaction(input: {
  commentId: string;
  fromWallet: string;
  mint: TipMint;
  amount: number;
}): Promise<{ transaction: string; mint: TipMint; recipientWallet: string; feeBps: number }> {
  const info = await getCommentTipInfo(input.commentId);
  if (!info) throw new Error("Comment not found");
  if (!info.tippingEnabled) throw new Error("Tipping disabled for this app");

  const connection = new Connection(defaultRpcUrl(), "confirmed");
  const from = new PublicKey(input.fromWallet);
  const to = new PublicKey(info.recipientWallet);
  const treasury =
    info.treasuryWallet && info.tipFeeBps > 0
      ? new PublicKey(info.treasuryWallet)
      : null;
  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");

  const tx = new Transaction({ feePayer: from, blockhash, lastValidBlockHeight });

  if (input.mint === "SOL") {
    const lamports = Math.floor(input.amount * 1e9);
    if (lamports < 5000) throw new Error("Minimum tip is 0.000005 SOL");
    const { recipient, fee } = splitAmount(BigInt(lamports), info.tipFeeBps);
    if (fee > BigInt(0) && treasury) {
      tx.add(SystemProgram.transfer({ fromPubkey: from, toPubkey: treasury, lamports: Number(fee) }));
    }
    tx.add(
      SystemProgram.transfer({
        fromPubkey: from,
        toPubkey: to,
        lamports: Number(recipient),
      }),
    );
  } else {
    const micro = BigInt(Math.floor(input.amount * 1e6));
    if (micro < BigInt(1)) throw new Error("Minimum tip is 0.000001 USDC");
    const { recipient, fee } = splitAmount(micro, info.tipFeeBps);
    const mint = new PublicKey(USDC_MINT_MAINNET);
    const fromAta = getAssociatedTokenAddressSync(mint, from);
    const toAta = getAssociatedTokenAddressSync(mint, to);
    if (fee > BigInt(0) && treasury) {
      const treasuryAta = getAssociatedTokenAddressSync(mint, treasury);
      tx.add(
        createTransferInstruction(fromAta, treasuryAta, from, fee, [], TOKEN_PROGRAM_ID),
      );
    }
    tx.add(
      createTransferInstruction(fromAta, toAta, from, recipient, [], TOKEN_PROGRAM_ID),
    );
  }

  return {
    transaction: tx.serialize({ requireAllSignatures: false }).toString("base64"),
    mint: input.mint,
    recipientWallet: info.recipientWallet,
    feeBps: info.tipFeeBps,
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
  const info = await getCommentTipInfo(input.commentId);
  if (!info) throw new Error("Comment not found");

  const existing = await prisma.protocolCommentTip.findUnique({
    where: { txSignature: input.txSignature },
  });
  if (existing) return { id: existing.id };

  const lamports =
    input.mint === "SOL" ? BigInt(Math.floor(input.amount * 1e9)) : null;
  const microUsdc =
    input.mint === "USDC" ? BigInt(Math.floor(input.amount * 1e6)) : null;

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
      appFeeBps: info.tipFeeBps,
    },
  });

  return { id: row.id };
}
