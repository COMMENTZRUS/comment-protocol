import { PublicKey } from "@solana/web3.js";
import { prisma } from "@/lib/prisma";
import { getRedis } from "@/lib/redis";
import {
  HUMANITY_TIER_WALLET_AGED,
  HUMANITY_TIER_WORLD_ID,
} from "./humanity";
import { createSolanaConnection, defaultRpcUrl } from "./rpc";

export const MIN_WALLET_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const FALLBACK_MAX_SIGNATURE_PAGES = 3;
const WALLET_AGED_NEG_CACHE_TTL_SEC = 6 * 60 * 60; // 6 hours
const WALLET_AGED_NEG_CACHE_TTL_MS = WALLET_AGED_NEG_CACHE_TTL_SEC * 1000;
const WALLET_AGED_L1_HYDRATION_TTL_MS = Math.min(
  60_000,
  Math.floor(WALLET_AGED_NEG_CACHE_TTL_MS / 4),
);
const WALLET_AGED_NEG_CACHE_MAX_ENTRIES = 5_000;

const walletAgedNegCache = new Map<string, number>();

function walletAgedNegRedisKey(wallet: string): string {
  return `wallet:aged:neg:${wallet}`;
}

function setL1NegCache(wallet: string, expiresAt: number): void {
  const now = Date.now();
  if (walletAgedNegCache.size >= WALLET_AGED_NEG_CACHE_MAX_ENTRIES) {
    for (const [k, exp] of walletAgedNegCache) {
      if (exp <= now) walletAgedNegCache.delete(k);
    }
    while (walletAgedNegCache.size >= WALLET_AGED_NEG_CACHE_MAX_ENTRIES) {
      const oldest = walletAgedNegCache.keys().next().value;
      if (oldest === undefined) break;
      walletAgedNegCache.delete(oldest);
    }
  }
  walletAgedNegCache.delete(wallet);
  walletAgedNegCache.set(wallet, expiresAt);
}

async function isWalletNegativelyCached(wallet: string): Promise<boolean> {
  const now = Date.now();
  const l1Exp = walletAgedNegCache.get(wallet);
  if (l1Exp !== undefined) {
    if (l1Exp > now) return true;
    walletAgedNegCache.delete(wallet);
  }

  const redis = getRedis();
  if (!redis) return false;
  try {
    const hit = await redis.get(walletAgedNegRedisKey(wallet));
    if (hit !== null) {
      setL1NegCache(wallet, now + WALLET_AGED_L1_HYDRATION_TTL_MS);
      return true;
    }
  } catch {
    /* ignore cache errors */
  }
  return false;
}

async function setWalletNegativeCache(wallet: string): Promise<void> {
  setL1NegCache(wallet, Date.now() + WALLET_AGED_NEG_CACHE_TTL_MS);
  const redis = getRedis();
  if (!redis) return;
  try {
    await redis.set(
      walletAgedNegRedisKey(wallet),
      "1",
      "EX",
      WALLET_AGED_NEG_CACHE_TTL_SEC,
    );
  } catch {
    /* optional distributed cache */
  }
}

async function clearWalletNegativeCache(wallet: string): Promise<void> {
  walletAgedNegCache.delete(wallet);
  const redis = getRedis();
  if (!redis) return;
  try {
    await redis.del(walletAgedNegRedisKey(wallet));
  } catch {
    /* optional distributed cache */
  }
}

export function clearWalletAgedNegativeCacheForTests(): void {
  walletAgedNegCache.clear();
}

type HeliusSignatureEntry = {
  signature?: string;
  blockTime?: number | null;
  err?: unknown;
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

type HeliusWalletAgeResult =
  | { status: "ok"; aged: boolean }
  | { status: "unsupported" }
  | { status: "transient_error" };

function isMethodUnsupportedError(error: { code?: number; message?: string }): boolean {
  if (error.code === -32601) return true;
  const msg = typeof error.message === "string" ? error.message : "";
  return /\bmethod\s+not\s+found\b|\bunknown\s+method\b/i.test(msg);
}

/**
 * Attempts an O(1) oldest-transaction lookup using Helius `getTransactionsForAddress`
 * (`sortOrder: "asc"`, `limit: 1`, `transactionDetails: "signatures"`, `commitment: "confirmed"`,
 * `filters: { status: "succeeded" }`).
 *
 * Strictly distinguishes `"unsupported"` (-32601 on non-Helius RPCs) from `"transient_error"`
 * (429/5xx/network/timeout) so callers fail closed on transient Helius outages instead of
 * falling back to standard RPC (H-V4-03).
 */
async function checkWalletAgeViaHelius(
  rpcUrl: string,
  wallet: string,
): Promise<HeliusWalletAgeResult> {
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
            commitment: "confirmed",
            filters: { status: "succeeded" },
          },
        ],
      }),
      cache: "no-store",
      signal: AbortSignal.timeout(6_000),
    });
    if (!res.ok) {
      if (res.status === 404 || res.status === 405 || res.status === 501) {
        return { status: "unsupported" };
      }
      return { status: "transient_error" };
    }
    const body = (await res.json()) as HeliusTransactionsForAddressResponse;
    if (body.error) {
      return isMethodUnsupportedError(body.error)
        ? { status: "unsupported" }
        : { status: "transient_error" };
    }
    if (body.result == null) {
      return { status: "transient_error" };
    }

    const items = Array.isArray(body.result)
      ? body.result
      : Array.isArray(body.result.data)
        ? body.result.data
        : null;
    if (!items) return { status: "transient_error" };
    if (items.length === 0) return { status: "ok", aged: false };

    const first = items[0];
    if (
      first &&
      first.err == null &&
      typeof first.blockTime === "number" &&
      Number.isFinite(first.blockTime) &&
      first.blockTime > 0
    ) {
      return {
        status: "ok",
        aged: Date.now() - first.blockTime * 1000 >= MIN_WALLET_AGE_MS,
      };
    }
    return { status: "ok", aged: false };
  } catch {
    return { status: "transient_error" };
  }
}

export type WalletAgeLookupResult =
  | { status: "ok"; aged: true }
  | { status: "not_found"; aged: false }
  | { status: "transient_error"; aged: false };

/**
 * Tri-state wallet age check (H-4): distinguishes aged (`ok`), definitively young/empty (`not_found`),
 * and RPC/Helius/pagination-exhaustion failures (`transient_error`) so transient outages never
 * poison the 6-hour negative cache.
 */
export async function checkWalletAgedOnChainDetailed(
  wallet: string,
  rpcUrl = defaultRpcUrl(),
): Promise<WalletAgeLookupResult> {
  let pubkey: PublicKey;
  try {
    pubkey = new PublicKey(wallet);
  } catch {
    return { status: "not_found", aged: false };
  }

  try {
    const canonicalWallet = pubkey.toBase58();

    // 1. Helius fast path: single O(1) ascending lookup avoids false rejections for
    //    active veteran wallets with >1,000 txs in the last 30 days.
    const heliusResult = await checkWalletAgeViaHelius(rpcUrl, canonicalWallet);
    if (heliusResult.status === "ok") {
      return heliusResult.aged
        ? { status: "ok", aged: true }
        : { status: "not_found", aged: false };
    }
    if (heliusResult.status === "transient_error") {
      // Fail closed on transient Helius 429/5xx/timeout without poisoning negative cache (H-V4-03 / H-4).
      return { status: "transient_error", aged: false };
    }

    // 2. Standard Solana RPC fallback (devnet / public RPCs) with bounded pagination.
    //    Never grant Tier 2 on transaction count alone: an observed succeeded transaction
    //    with `blockTime <= now - MIN_WALLET_AGE_MS` is strictly required (H-V4-03).
    const connection = createSolanaConnection("confirmed", 15_000, rpcUrl);
    const cutoffSec = (Date.now() - MIN_WALLET_AGE_MS) / 1000;
    let before: string | undefined;

    for (let page = 0; page < FALLBACK_MAX_SIGNATURE_PAGES; page += 1) {
      const sigs = await connection.getSignaturesForAddress(pubkey, {
        limit: 1000,
        ...(before ? { before } : {}),
      });
      if (sigs.length === 0) {
        return { status: "not_found", aged: false };
      }

      for (let i = sigs.length - 1; i >= 0; i -= 1) {
        const entry = sigs[i];
        if (
          entry.err == null &&
          typeof entry.blockTime === "number" &&
          Number.isFinite(entry.blockTime) &&
          entry.blockTime > 0 &&
          entry.blockTime <= cutoffSec
        ) {
          return { status: "ok", aged: true };
        }
      }

      if (sigs.length < 1000) {
        // Reached complete history of this wallet and no tx is >= 30 days old.
        return { status: "not_found", aged: false };
      }
      before = sigs[sigs.length - 1].signature;
    }

    // Exhausted fallback pages without reaching oldest tx: inconclusive (do NOT poison negative cache).
    return { status: "transient_error", aged: false };
  } catch {
    return { status: "transient_error", aged: false };
  }
}

export async function isWalletAgedOnChain(
  wallet: string,
  rpcUrl = defaultRpcUrl(),
): Promise<boolean> {
  const res = await checkWalletAgedOnChainDetailed(wallet, rpcUrl);
  return res.status === "ok";
}

/** Tier 2: wallet aged on Solana or on-chain protocol profile exists. */
export async function maybeBumpWalletAgedTier(
  userId: string | null | undefined,
  wallet: string,
): Promise<void> {
  if (!userId || !wallet) return;
  const cleanWallet = wallet.trim();
  if (!cleanWallet) return;

  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { humanityTier: true, onChainProfilePda: true },
  });
  if (!user || user.humanityTier >= HUMANITY_TIER_WORLD_ID) return;
  if (user.humanityTier >= HUMANITY_TIER_WALLET_AGED) {
    await clearWalletNegativeCache(cleanWallet);
    return;
  }

  let aged = Boolean(user.onChainProfilePda);
  if (!aged) {
    if (await isWalletNegativelyCached(cleanWallet)) {
      return;
    }
    const lookup = await checkWalletAgedOnChainDetailed(cleanWallet);
    if (lookup.status === "not_found") {
      // H-4: Only cache definitive negatives; transient RPC/Helius errors bypass negative cache.
      await setWalletNegativeCache(cleanWallet);
      return;
    }
    if (lookup.status !== "ok") {
      return;
    }
    aged = true;
  }

  await clearWalletNegativeCache(cleanWallet);
  await prisma.user.updateMany({
    where: { id: userId, humanityTier: { lt: HUMANITY_TIER_WALLET_AGED } },
    data: { humanityTier: HUMANITY_TIER_WALLET_AGED },
  });
}
