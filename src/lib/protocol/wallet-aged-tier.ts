import { Connection, PublicKey } from "@solana/web3.js";
import { prisma } from "@/lib/prisma";
import {
  HUMANITY_TIER_WALLET_AGED,
  HUMANITY_TIER_WORLD_ID,
} from "./humanity";
import { defaultRpcUrl } from "./rpc";

export const MIN_WALLET_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const FALLBACK_MAX_SIGNATURE_PAGES = 3;

type HeliusSignatureEntry = {
  signature?: string;
  blockTime?: number | null;
};

type HeliusTransactionsForAddressResponse = {
  result?:
    | {
        data?: HeliusSignatureEntry[];
        paginationToken?: string | null;
      }
    | HeliusSignatureEntry[];
  error?: {
    code?: number;
    message?: string;
  };
};

/**
 * Attempts an O(1) oldest-transaction lookup using Helius `getTransactionsForAddress`
 * (`sortOrder: "asc"`, `limit: 1`, `transactionDetails: "signatures"`).
 *
 * Returns:
 * - `true` / `false` when Helius answered definitively, or
 * - `null` when the RPC does not support `getTransactionsForAddress` (triggering standard RPC fallback).
 */
async function checkWalletAgeViaHelius(
  rpcUrl: string,
  wallet: string,
): Promise<boolean | null> {
  try {
    const res = await fetch(rpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "getTransactionsForAddress",
        params: [
          wallet,
          {
            sortOrder: "asc",
            limit: 1,
            transactionDetails: "signatures",
          },
        ],
      }),
      cache: "no-store",
      signal: AbortSignal.timeout(6_000),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as HeliusTransactionsForAddressResponse;
    if (body.error || body.result == null) return null;

    const items = Array.isArray(body.result)
      ? body.result
      : Array.isArray(body.result.data)
        ? body.result.data
        : null;
    if (!items) return null;
    if (items.length === 0) return false;

    const first = items[0];
    if (typeof first?.blockTime === "number" && Number.isFinite(first.blockTime) && first.blockTime > 0) {
      return Date.now() - first.blockTime * 1000 >= MIN_WALLET_AGE_MS;
    }
    return null;
  } catch {
    return null;
  }
}

export async function isWalletAgedOnChain(
  wallet: string,
  rpcUrl = defaultRpcUrl(),
): Promise<boolean> {
  try {
    const pubkey = new PublicKey(wallet);
    const canonicalWallet = pubkey.toBase58();

    // 1. Helius fast path: single O(1) ascending lookup avoids false rejections for
    //    active veteran wallets with >1,000 txs in the last 30 days.
    const heliusResult = await checkWalletAgeViaHelius(rpcUrl, canonicalWallet);
    if (heliusResult !== null) {
      return heliusResult;
    }

    // 2. Standard Solana RPC fallback (devnet / public RPCs) with bounded pagination
    //    so active wallets with >1,000 recent transactions aren't falsely rejected.
    const connection = new Connection(rpcUrl, "confirmed");
    let before: string | undefined;
    let totalSeen = 0;

    for (let page = 0; page < FALLBACK_MAX_SIGNATURE_PAGES; page += 1) {
      const sigs = await connection.getSignaturesForAddress(pubkey, {
        limit: 1000,
        ...(before ? { before } : {}),
      });
      if (sigs.length === 0) {
        return totalSeen >= 1000;
      }
      totalSeen += sigs.length;
      const oldest = sigs[sigs.length - 1];
      if (typeof oldest.blockTime === "number" && oldest.blockTime > 0) {
        if (Date.now() - oldest.blockTime * 1000 >= MIN_WALLET_AGE_MS) {
          return true;
        }
        if (sigs.length < 1000) {
          return false;
        }
        before = oldest.signature;
        continue;
      }
      // Rare pruned blockTime on older slots: preserve >=100 tx heuristic.
      return totalSeen >= 100;
    }

    // Wallet has >= 3,000 confirmed transactions in history (active veteran account).
    return true;
  } catch {
    return false;
  }
}

/** Tier 2: wallet aged on Solana or on-chain protocol profile exists. */
export async function maybeBumpWalletAgedTier(
  userId: string | null | undefined,
  wallet: string,
): Promise<void> {
  if (!userId || !wallet) return;
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { humanityTier: true, onChainProfilePda: true },
  });
  if (!user || user.humanityTier >= HUMANITY_TIER_WORLD_ID) return;
  if (user.humanityTier >= HUMANITY_TIER_WALLET_AGED) return;

  const aged = Boolean(user.onChainProfilePda) || (await isWalletAgedOnChain(wallet));
  if (!aged) return;

  await prisma.user.updateMany({
    where: { id: userId, humanityTier: { lt: HUMANITY_TIER_WALLET_AGED } },
    data: { humanityTier: HUMANITY_TIER_WALLET_AGED },
  });
}
