import { PublicKey, Transaction, TransactionInstruction } from "@solana/web3.js";
import {
  createAssociatedTokenAccountIdempotentInstruction,
  createTransferInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";

export interface SolanaPoolDonationLeg {
  owner: string;
  amountMicroUsdc: bigint;
  role: "pool" | "protocol_fee";
}

/**
 * Computes the 1-leg (domain/topic) or atomic 2-leg (board: 96.5% pool reserve + 3.5% protocol revenue)
 * Solana USDC transfer plan for `PrizePoolPanel`, matching `POST /api/pools/donate` and TopNews `BoardPrizePoolBar`.
 */
export function computeSolanaPoolDonationLegs(params: {
  topicType: string;
  totalMicroUsdc: bigint;
  solanaDepositOwner: string;
  solanaRevenueAddress?: string | null;
  poolShareBps?: number | null;
}): SolanaPoolDonationLeg[] {
  const total = params.totalMicroUsdc;
  if (total <= BigInt(0)) return [];

  const depositOwner = params.solanaDepositOwner.trim();
  const revenueAddr = params.solanaRevenueAddress?.trim() || null;
  const isBoard = params.topicType.trim().toLowerCase() === "board";

  if (isBoard && revenueAddr && revenueAddr !== depositOwner) {
    const shareBps = BigInt(
      typeof params.poolShareBps === "number" &&
        Number.isFinite(params.poolShareBps) &&
        params.poolShareBps > 0 &&
        params.poolShareBps < 10_000
        ? Math.floor(params.poolShareBps)
        : 9650
    );
    const poolMicro = (total * shareBps) / BigInt(10_000);
    const feeMicro = total - poolMicro;
    if (poolMicro > BigInt(0) && feeMicro > BigInt(0)) {
      return [
        { owner: depositOwner, amountMicroUsdc: poolMicro, role: "pool" },
        { owner: revenueAddr, amountMicroUsdc: feeMicro, role: "protocol_fee" },
      ];
    }
  }

  return [{ owner: depositOwner, amountMicroUsdc: total, role: "pool" }];
}

/**
 * Builds the SPL Token ATA-idempotent + transfer instructions for a Solana prize pool donation.
 */
export function buildSolanaPoolDonationInstructions(params: {
  payerPk: PublicKey;
  mintPk: PublicKey;
  legs: SolanaPoolDonationLeg[];
}): TransactionInstruction[] {
  const fromAta = getAssociatedTokenAddressSync(params.mintPk, params.payerPk, false);
  const instructions: TransactionInstruction[] = [];
  for (const leg of params.legs) {
    const destOwnerPk = new PublicKey(leg.owner);
    const toAta = getAssociatedTokenAddressSync(params.mintPk, destOwnerPk, true);
    instructions.push(
      createAssociatedTokenAccountIdempotentInstruction(
        params.payerPk,
        toAta,
        destOwnerPk,
        params.mintPk
      ),
      createTransferInstruction(fromAta, toAta, params.payerPk, leg.amountMicroUsdc)
    );
  }
  return instructions;
}

export function addSolanaPoolDonationLegsToTx(
  tx: Transaction,
  params: {
    payerPk: PublicKey;
    mintPk: PublicKey;
    legs: SolanaPoolDonationLeg[];
  }
): Transaction {
  for (const ix of buildSolanaPoolDonationInstructions(params)) {
    tx.add(ix);
  }
  return tx;
}
