import {
  PublicKey,
  SystemProgram,
  Transaction,
  type ParsedInstruction,
  type PartiallyDecodedInstruction,
} from "@solana/web3.js";
import {
  createAssociatedTokenAccountIdempotentInstruction,
  createTransferInstruction,
  getAssociatedTokenAddressSync,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import bs58 from "bs58";
import { prisma } from "@/lib/prisma";
import { createSolanaConnection } from "@/lib/protocol/rpc";
import { prependPriorityFeeInstructions } from "@/lib/protocol/solana-priority-fee";
import { getAppPolicy } from "@/lib/protocol/app-policy";
import { isValidSolanaPubkey } from "@/lib/protocol/signature";

export const USDC_MINT_MAINNET = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const MIN_SOL_TIP_LAMPORTS = BigInt(5_000);
/** Minimum USDC tip is $0.10 (100,000 micro-USDC) to deter ATA rent-harvesting (M-V4-01). */
export const MIN_USDC_TIP = BigInt(100_000);
/** Hard ceiling on app tip fee (50%) so recipient transfer is never 0 (M-V4-01). */
export const MAX_TIP_FEE_BPS = 5_000;
/** Standard rent-exempt minimum for a 165-byte SPL Token Account (~0.00203928 SOL). */
export const ESTIMATED_ATA_RENT_LAMPORTS = 2_039_280;

const MAX_TIP_TX_AGE_SECONDS = 86_400; // 24 hours
const MAX_TIP_TX_FUTURE_SKEW_SECONDS = 300; // 5 minutes
const COMMENT_CREATED_SKEW_SECONDS = 60;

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
  recipientWallet: string | null;
  tippable: boolean;
  untippableReason?: string;
  tippingEnabled: boolean;
  tipFeeBps: number;
  treasuryWallet: string | null;
  supportedMints: TipMint[];
  tipCount: number;
  totalSolLamports: string;
  totalUsdcMicro: string;
};

type CommentTipContext = {
  info: CommentTipInfo;
  commentUserId: string | null;
  commentCreatedAt: Date;
};

function clampTipFeeBps(rawFeeBps: number): number {
  if (!Number.isFinite(rawFeeBps)) return 0;
  return Math.min(MAX_TIP_FEE_BPS, Math.max(0, Math.trunc(rawFeeBps)));
}

async function resolveTreasuryWallet(appId: string): Promise<string | null> {
  const policy = await getAppPolicy(appId);
  const wallet = policy?.treasuryWallet ?? null;
  if (!wallet || !isValidSolanaPubkey(wallet)) return null;
  return wallet;
}

async function getCommentTipContext(commentId: string): Promise<CommentTipContext | null> {
  const comment = await prisma.protocolComment.findUnique({
    where: { id: commentId, hidden: false },
    select: {
      id: true,
      appId: true,
      authorWallet: true,
      isDelegatedSigner: true,
      userId: true,
      createdAt: true,
      user: { select: { walletAddress: true } },
      app: true,
    },
  });
  if (!comment) return null;

  // M-13 / M-V4-13: Route tips strictly to the commenter's canonical `user.walletAddress`.
  // NEVER fall back to an ephemeral delegated session key (`authorWallet`) when
  // `isDelegatedSigner` is true and no persistent wallet is linked.
  const canonicalWallet = comment.user?.walletAddress?.trim() || null;
  const hasCanonicalWallet = Boolean(
    canonicalWallet && isValidSolanaPubkey(canonicalWallet),
  );

  let recipientWallet: string | null = null;
  let untippableReason: string | undefined;

  if (hasCanonicalWallet) {
    recipientWallet = canonicalWallet;
  } else if (comment.isDelegatedSigner) {
    recipientWallet = null;
    untippableReason =
      "Comment author signed with a delegated session key and has not linked a persistent Solana wallet yet.";
  } else if (isValidSolanaPubkey(comment.authorWallet)) {
    recipientWallet = comment.authorWallet;
  } else {
    recipientWallet = null;
    untippableReason = "Comment author does not have a valid Solana wallet address.";
  }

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
  const tipFeeBps = clampTipFeeBps(comment.app.tipFeeBps);
  const tippable = Boolean(comment.app.tippingEnabled && recipientWallet);

  return {
    info: {
      commentId: comment.id,
      appId: comment.appId,
      recipientWallet,
      tippable,
      ...(untippableReason ? { untippableReason } : {}),
      tippingEnabled: comment.app.tippingEnabled,
      tipFeeBps,
      treasuryWallet,
      supportedMints: ["SOL", "USDC"],
      tipCount: tips.length,
      totalSolLamports: totalSol.toString(),
      totalUsdcMicro: totalUsdc.toString(),
    },
    commentUserId: comment.userId ?? null,
    commentCreatedAt: comment.createdAt,
  };
}

export async function getCommentTipInfo(commentId: string): Promise<CommentTipInfo | null> {
  const ctx = await getCommentTipContext(commentId);
  return ctx?.info ?? null;
}

function splitAmount(total: bigint, feeBps: number): { recipient: bigint; fee: bigint } {
  const clampedBps = clampTipFeeBps(feeBps);
  if (clampedBps <= 0) return { recipient: total, fee: BigInt(0) };
  const fee = (total * BigInt(clampedBps)) / BigInt(10000);
  return { recipient: total - fee, fee };
}

function isParsedInstruction(
  ix: ParsedInstruction | PartiallyDecodedInstruction,
): ix is ParsedInstruction {
  return "parsed" in ix && ix.parsed !== undefined && ix.parsed !== null;
}

function parsePositiveBigInt(raw: unknown): bigint {
  if (typeof raw === "bigint") return raw > BigInt(0) ? raw : BigInt(0);
  if (typeof raw === "number") {
    return Number.isSafeInteger(raw) && raw > 0 ? BigInt(raw) : BigInt(0);
  }
  if (typeof raw === "string" && /^\d+$/.test(raw.trim())) {
    const val = BigInt(raw.trim());
    return val > BigInt(0) ? val : BigInt(0);
  }
  return BigInt(0);
}

export async function prepareCommentTipTransaction(input: {
  commentId: string;
  fromWallet: string;
  mint: TipMint;
  amount: number;
  fromUserId?: string | null;
}): Promise<{
  transaction: string;
  mint: TipMint;
  recipientWallet: string;
  feeBps: number;
  createsRecipientAta: boolean;
  createsTreasuryAta: boolean;
  estimatedRentLamports: number;
}> {
  const ctx = await getCommentTipContext(input.commentId);
  if (!ctx) throw new TipError("Comment not found", 404);
  const { info } = ctx;
  if (!info.tippingEnabled) throw new TipError("Tipping disabled for this app", 400);
  if (!info.tippable || !info.recipientWallet) {
    throw new TipError(
      info.untippableReason || "Comment author has not linked a persistent Solana wallet",
      400,
    );
  }

  if (
    input.fromWallet === info.recipientWallet ||
    (input.fromUserId && ctx.commentUserId && input.fromUserId === ctx.commentUserId)
  ) {
    throw new TipError("Cannot tip your own comment", 400);
  }

  const from = new PublicKey(input.fromWallet);
  if (!PublicKey.isOnCurve(from.toBytes())) {
    throw new TipError("Invalid sender wallet: must be an on-curve Ed25519 address", 400);
  }
  const to = new PublicKey(info.recipientWallet);
  if (!PublicKey.isOnCurve(to.toBytes())) {
    throw new TipError("Invalid recipient wallet: must be an on-curve Ed25519 address", 400);
  }

  const connection = createSolanaConnection("confirmed");
  const effectiveFeeBps =
    info.treasuryWallet && info.tipFeeBps > 0 ? clampTipFeeBps(info.tipFeeBps) : 0;
  const treasury =
    effectiveFeeBps > 0 && info.treasuryWallet ? new PublicKey(info.treasuryWallet) : null;

  const tx = new Transaction();
  tx.feePayer = from;

  let createsRecipientAta = false;
  let createsTreasuryAta = false;
  let estimatedRentLamports = 0;

  if (input.mint === "SOL") {
    const lamports = decimalToBaseUnits(input.amount, 9);
    if (lamports < MIN_SOL_TIP_LAMPORTS) {
      throw new TipError("Minimum tip is 0.000005 SOL", 400);
    }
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
    if (micro < MIN_USDC_TIP) {
      throw new TipError("Minimum tip is 0.10 USDC", 400);
    }
    const { recipient, fee } = splitAmount(micro, effectiveFeeBps);
    const mint = new PublicKey(USDC_MINT_MAINNET);
    const fromAta = getAssociatedTokenAddressSync(mint, from, false);
    const toAta = getAssociatedTokenAddressSync(mint, to, false);
    const sameTreasuryAndRecipient = Boolean(treasury && treasury.equals(to));
    const treasuryAta =
      fee > BigInt(0) && treasury
        ? sameTreasuryAndRecipient
          ? toAta
          : getAssociatedTokenAddressSync(mint, treasury, true)
        : null;

    // M-V4-01: Pre-check on-chain ATA existence so callers receive full rent disclosure
    // and we only emit ATA creation instructions for missing accounts.
    const accountsToCheck: PublicKey[] = [toAta];
    if (treasuryAta && !sameTreasuryAndRecipient) {
      accountsToCheck.push(treasuryAta);
    }
    const ataInfos = await connection.getMultipleAccountsInfo(accountsToCheck, "confirmed");
    createsRecipientAta = ataInfos[0] === null;
    createsTreasuryAta =
      Boolean(treasuryAta && !sameTreasuryAndRecipient) && ataInfos[1] === null;
    estimatedRentLamports =
      (createsRecipientAta ? ESTIMATED_ATA_RENT_LAMPORTS : 0) +
      (createsTreasuryAta ? ESTIMATED_ATA_RENT_LAMPORTS : 0);

    if (fee > BigInt(0) && treasury && treasuryAta) {
      if (createsTreasuryAta) {
        tx.add(
          createAssociatedTokenAccountIdempotentInstruction(from, treasuryAta, treasury, mint),
        );
      }
      if (sameTreasuryAndRecipient && createsRecipientAta) {
        tx.add(createAssociatedTokenAccountIdempotentInstruction(from, toAta, to, mint));
      }
      tx.add(createTransferInstruction(fromAta, treasuryAta, from, fee, [], TOKEN_PROGRAM_ID));
    }

    if (createsRecipientAta && !(fee > BigInt(0) && sameTreasuryAndRecipient)) {
      tx.add(createAssociatedTokenAccountIdempotentInstruction(from, toAta, to, mint));
    }
    tx.add(createTransferInstruction(fromAta, toAta, from, recipient, [], TOKEN_PROGRAM_ID));
  }

  // L-V4-02: Prepend priority fee instructions BEFORE fetching the latest blockhash.
  await prependPriorityFeeInstructions(tx, {
    rpcUrl: connection.rpcEndpoint,
    feePayer: from,
    computeUnitLimit: input.mint === "USDC" ? 120_000 : 50_000,
  });

  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
  tx.recentBlockhash = blockhash;
  tx.lastValidBlockHeight = lastValidBlockHeight;

  return {
    transaction: tx.serialize({ requireAllSignatures: false }).toString("base64"),
    mint: input.mint,
    recipientWallet: info.recipientWallet,
    feeBps: effectiveFeeBps,
    createsRecipientAta,
    createsTreasuryAta,
    estimatedRentLamports,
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

  const ctx = await getCommentTipContext(input.commentId);
  if (!ctx) throw new TipError("Comment not found", 404);
  const { info } = ctx;
  if (!info.tippingEnabled) throw new TipError("Tipping disabled for this app", 400);
  if (!info.tippable || !info.recipientWallet) {
    throw new TipError(
      info.untippableReason || "Comment author has not linked a persistent Solana wallet",
      400,
    );
  }

  // H-V4-12: Reject self-tips by wallet OR user ID to prevent badge/passport farming.
  if (
    input.fromWallet === info.recipientWallet ||
    (input.fromUserId && ctx.commentUserId && input.fromUserId === ctx.commentUserId)
  ) {
    throw new TipError("Cannot tip your own comment", 400);
  }

  const existing = await prisma.protocolCommentTip.findUnique({
    where: { txSignature: input.txSignature },
    select: { id: true, commentId: true, fromWallet: true },
  });
  if (existing) {
    if (existing.commentId === input.commentId && existing.fromWallet === input.fromWallet) {
      return { id: existing.id };
    }
    throw new TipError("Transaction signature already recorded", 409);
  }

  const effectiveFeeBps =
    info.treasuryWallet && info.tipFeeBps > 0 ? clampTipFeeBps(info.tipFeeBps) : 0;
  const lamports = input.mint === "SOL" ? decimalToBaseUnits(input.amount, 9) : null;
  const microUsdc = input.mint === "USDC" ? decimalToBaseUnits(input.amount, 6) : null;

  if (input.mint === "SOL" && (lamports === null || lamports < MIN_SOL_TIP_LAMPORTS)) {
    throw new TipError("Minimum tip is 0.000005 SOL", 400);
  }
  if (input.mint === "USDC" && (microUsdc === null || microUsdc < MIN_USDC_TIP)) {
    throw new TipError("Minimum tip is 0.10 USDC", 400);
  }

  const connection = createSolanaConnection("finalized");
  const tx = await connection.getParsedTransaction(input.txSignature, {
    commitment: "finalized",
    maxSupportedTransactionVersion: 0,
  });

  if (!tx || !tx.meta || tx.meta.err !== null) {
    throw new TipError("Tip transaction not finalized or failed on-chain", 400);
  }

  // H-V4-12: Require blockTime within 24h and >= comment.createdAt - 60s (blocks historical tx replay).
  const nowSec = Math.floor(Date.now() / 1000);
  if (typeof tx.blockTime !== "number" || !Number.isFinite(tx.blockTime)) {
    throw new TipError("Tip transaction is missing on-chain blockTime", 400);
  }
  if (
    nowSec - tx.blockTime > MAX_TIP_TX_AGE_SECONDS ||
    tx.blockTime > nowSec + MAX_TIP_TX_FUTURE_SKEW_SECONDS
  ) {
    throw new TipError("Tip transaction timestamp is outside the allowed 24-hour window", 400);
  }
  const commentCreatedSec = Math.floor(ctx.commentCreatedAt.getTime() / 1000);
  if (tx.blockTime < commentCreatedSec - COMMENT_CREATED_SKEW_SECONDS) {
    throw new TipError("Tip transaction predates the target comment", 400);
  }

  const accountKeys = tx.transaction.message.accountKeys;
  const signerMatches = accountKeys.some(
    (k) => k.signer && k.pubkey.toBase58() === input.fromWallet,
  );
  if (!signerMatches) {
    throw new TipError("Transaction signer does not match fromWallet", 400);
  }

  const allInstructions: Array<ParsedInstruction | PartiallyDecodedInstruction> = [
    ...tx.transaction.message.instructions,
    ...(tx.meta.innerInstructions?.flatMap((inner) => inner.instructions) ?? []),
  ];

  const recipientWallet = info.recipientWallet;
  const treasuryWallet = effectiveFeeBps > 0 ? info.treasuryWallet : null;

  if (input.mint === "SOL") {
    const { recipient: expectedRecipient, fee: expectedFee } = splitAmount(
      lamports!,
      effectiveFeeBps,
    );

    // H-V4-12: Verify explicit SystemProgram transfer instruction(s) from `fromWallet`.
    let ixToRecipient = BigInt(0);
    let ixToTreasury = BigInt(0);
    for (const ix of allInstructions) {
      if (!isParsedInstruction(ix)) continue;
      if (ix.program !== "system" && !ix.programId.equals(SystemProgram.programId)) continue;
      const parsed = ix.parsed as {
        type?: unknown;
        info?: { source?: unknown; destination?: unknown; lamports?: unknown };
      };
      if (parsed?.type !== "transfer" || !parsed.info) continue;
      if (parsed.info.source !== input.fromWallet) continue;
      const amt = parsePositiveBigInt(parsed.info.lamports);
      if (amt <= BigInt(0)) continue;
      if (parsed.info.destination === recipientWallet) {
        ixToRecipient += amt;
      }
      if (treasuryWallet && parsed.info.destination === treasuryWallet) {
        ixToTreasury += amt;
      }
    }

    const fromIdx = accountKeys.findIndex((k) => k.pubkey.toBase58() === input.fromWallet);
    const recipientIdx = accountKeys.findIndex((k) => k.pubkey.toBase58() === recipientWallet);
    if (fromIdx < 0 || recipientIdx < 0) {
      throw new TipError("Sender or recipient wallet not found in transaction", 400);
    }

    const preFrom = BigInt(tx.meta.preBalances[fromIdx] ?? 0);
    const postFrom = BigInt(tx.meta.postBalances[fromIdx] ?? 0);
    const senderOutflow = preFrom - postFrom;
    const totalExpected =
      effectiveFeeBps > 0 && expectedFee > BigInt(0) && treasuryWallet
        ? expectedRecipient + expectedFee
        : expectedRecipient;
    if (senderOutflow < totalExpected) {
      throw new TipError("Sender SOL outflow could not be verified on-chain", 400);
    }

    const preBal = BigInt(tx.meta.preBalances[recipientIdx] ?? 0);
    const postBal = BigInt(tx.meta.postBalances[recipientIdx] ?? 0);
    const delta = postBal - preBal;

    if (effectiveFeeBps > 0 && expectedFee > BigInt(0) && treasuryWallet) {
      if (treasuryWallet === recipientWallet) {
        if (delta < expectedRecipient + expectedFee || ixToRecipient < expectedRecipient + expectedFee) {
          throw new TipError("On-chain SOL transfer and treasury fee could not be verified", 400);
        }
      } else {
        if (delta < expectedRecipient || ixToRecipient < expectedRecipient) {
          throw new TipError("On-chain SOL transfer could not be verified", 400);
        }
        const treasuryIdx = accountKeys.findIndex((k) => k.pubkey.toBase58() === treasuryWallet);
        if (treasuryIdx < 0) {
          throw new TipError("Treasury fee wallet not found in transaction", 400);
        }
        const preTreasury = BigInt(tx.meta.preBalances[treasuryIdx] ?? 0);
        const postTreasury = BigInt(tx.meta.postBalances[treasuryIdx] ?? 0);
        if (postTreasury - preTreasury < expectedFee || ixToTreasury < expectedFee) {
          throw new TipError("On-chain SOL treasury fee transfer could not be verified", 400);
        }
      }
    } else if (delta < expectedRecipient || ixToRecipient < expectedRecipient) {
      throw new TipError("On-chain SOL transfer could not be verified", 400);
    }
  } else {
    const { recipient: expectedRecipient, fee: expectedFee } = splitAmount(
      microUsdc!,
      effectiveFeeBps,
    );

    const mintPk = new PublicKey(USDC_MINT_MAINNET);
    const usdcAccountsByOwner = new Map<string, Set<string>>();
    const registerOwnerAccount = (owner: string, accountPubkey: string) => {
      let set = usdcAccountsByOwner.get(owner);
      if (!set) {
        set = new Set<string>();
        usdcAccountsByOwner.set(owner, set);
      }
      set.add(accountPubkey);
    };

    for (const b of [...(tx.meta.preTokenBalances ?? []), ...(tx.meta.postTokenBalances ?? [])]) {
      if (b.mint !== USDC_MINT_MAINNET || !b.owner) continue;
      const acctKey = accountKeys[b.accountIndex]?.pubkey.toBase58();
      if (acctKey) {
        registerOwnerAccount(b.owner, acctKey);
      }
    }

    // Also include canonical ATAs for recipient and treasury in case balances omitted zero-init rows.
    const recipientAta = getAssociatedTokenAddressSync(
      mintPk,
      new PublicKey(recipientWallet),
      true,
    ).toBase58();
    registerOwnerAccount(recipientWallet, recipientAta);
    if (treasuryWallet) {
      const treasuryAta = getAssociatedTokenAddressSync(
        mintPk,
        new PublicKey(treasuryWallet),
        true,
      ).toBase58();
      registerOwnerAccount(treasuryWallet, treasuryAta);
    }

    const senderUsdcAccounts = usdcAccountsByOwner.get(input.fromWallet) ?? new Set<string>();
    const recipientUsdcAccounts = usdcAccountsByOwner.get(recipientWallet) ?? new Set<string>();
    const treasuryUsdcAccounts = treasuryWallet
      ? usdcAccountsByOwner.get(treasuryWallet) ?? new Set<string>()
      : new Set<string>();

    // H-V4-12: Verify explicit SPL Token transfer / transferChecked instructions authorized by `fromWallet`.
    let ixToRecipient = BigInt(0);
    let ixToTreasury = BigInt(0);
    for (const ix of allInstructions) {
      if (!isParsedInstruction(ix)) continue;
      if (ix.program !== "spl-token" && !ix.programId.equals(TOKEN_PROGRAM_ID)) continue;
      const parsed = ix.parsed as {
        type?: unknown;
        info?: {
          source?: unknown;
          destination?: unknown;
          authority?: unknown;
          multisigAuthority?: unknown;
          mint?: unknown;
          amount?: unknown;
          tokenAmount?: { amount?: unknown };
        };
      };
      if (!parsed?.info) continue;
      const ixType = parsed.type;
      if (ixType !== "transfer" && ixType !== "transferChecked") continue;

      const authority =
        typeof parsed.info.authority === "string"
          ? parsed.info.authority
          : typeof parsed.info.multisigAuthority === "string"
            ? parsed.info.multisigAuthority
            : "";
      if (authority !== input.fromWallet) continue;

      const source = typeof parsed.info.source === "string" ? parsed.info.source : "";
      const destination = typeof parsed.info.destination === "string" ? parsed.info.destination : "";
      if (!source || !destination || !senderUsdcAccounts.has(source)) continue;

      if (ixType === "transferChecked" && parsed.info.mint !== USDC_MINT_MAINNET) continue;

      const rawAmt =
        ixType === "transferChecked" ? parsed.info.tokenAmount?.amount : parsed.info.amount;
      const amt = parsePositiveBigInt(rawAmt);
      if (amt <= BigInt(0)) continue;

      if (recipientUsdcAccounts.has(destination)) {
        ixToRecipient += amt;
      }
      if (treasuryWallet && treasuryUsdcAccounts.has(destination)) {
        ixToTreasury += amt;
      }
    }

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

    const senderOutflow = -sumUsdcDelta(input.fromWallet);
    const totalExpected =
      effectiveFeeBps > 0 && expectedFee > BigInt(0) && treasuryWallet
        ? expectedRecipient + expectedFee
        : expectedRecipient;
    if (senderOutflow < totalExpected) {
      throw new TipError("Sender USDC outflow could not be verified on-chain", 400);
    }

    const delta = sumUsdcDelta(recipientWallet);
    if (effectiveFeeBps > 0 && expectedFee > BigInt(0) && treasuryWallet) {
      if (treasuryWallet === recipientWallet) {
        if (delta < expectedRecipient + expectedFee || ixToRecipient < expectedRecipient + expectedFee) {
          throw new TipError("On-chain USDC transfer and treasury fee could not be verified", 400);
        }
      } else {
        if (delta < expectedRecipient || ixToRecipient < expectedRecipient) {
          throw new TipError("On-chain USDC transfer could not be verified", 400);
        }
        const treasuryDelta = sumUsdcDelta(treasuryWallet);
        if (treasuryDelta < expectedFee || ixToTreasury < expectedFee) {
          throw new TipError("On-chain USDC treasury fee transfer could not be verified", 400);
        }
      }
    } else if (delta < expectedRecipient || ixToRecipient < expectedRecipient) {
      throw new TipError("On-chain USDC transfer could not be verified", 400);
    }
  }

  // H-V4-12: Atomically lock and enforce cross-table uniqueness on `txSignature`
  // before inserting the `ProtocolCommentTip` row.
  try {
    return await prisma.$transaction(async (txClient) => {
      await txClient.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`tip-tx:${input.txSignature}`}))`;

      const [existingTip, existingLedger, existingDonation, existingRevenue, existingDomain] =
        await Promise.all([
          txClient.protocolCommentTip.findUnique({
            where: { txSignature: input.txSignature },
            select: { id: true, commentId: true, fromWallet: true },
          }),
          txClient.userWalletLedger.findUnique({
            where: { txHash: input.txSignature },
            select: { id: true },
          }),
          txClient.prizePoolDonation.findUnique({
            where: { txHash: input.txSignature },
            select: { id: true },
          }),
          txClient.protocolRevenueEvent.findUnique({
            where: { txHash: input.txSignature },
            select: { id: true },
          }),
          txClient.domain.findUnique({
            where: { creationTxSignature: input.txSignature },
            select: { id: true },
          }),
        ]);

      if (existingTip) {
        if (existingTip.commentId === input.commentId && existingTip.fromWallet === input.fromWallet) {
          return { id: existingTip.id };
        }
        throw new TipError("Transaction signature already recorded", 409);
      }

      if (existingLedger || existingDonation || existingRevenue || existingDomain) {
        throw new TipError(
          "Transaction signature was already used for another protocol payment",
          409,
        );
      }

      const row = await txClient.protocolCommentTip.create({
        data: {
          appId: info.appId,
          commentId: input.commentId,
          fromWallet: input.fromWallet,
          toWallet: recipientWallet,
          fromUserId: input.fromUserId ?? null,
          mint: input.mint,
          amountLamports: lamports,
          amountMicroUsdc: microUsdc,
          txSignature: input.txSignature,
          appFeeBps: effectiveFeeBps,
        },
        select: { id: true },
      });
      return { id: row.id };
    });
  } catch (err) {
    if (err instanceof TipError) throw err;
    if ((err as { code?: string })?.code === "P2002") {
      const dupe = await prisma.protocolCommentTip.findUnique({
        where: { txSignature: input.txSignature },
        select: { id: true, commentId: true, fromWallet: true },
      });
      if (dupe && dupe.commentId === input.commentId && dupe.fromWallet === input.fromWallet) {
        return { id: dupe.id };
      }
      throw new TipError("Transaction signature already recorded", 409);
    }
    throw err;
  }
}
