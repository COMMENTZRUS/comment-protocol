import crypto from "node:crypto";
import { PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { DOMAIN_MINT_RECIPIENT } from "@/lib/domain-mint-payment";
import {
  formatMicroUsdc,
  isValidEthAddress,
  MICRO_USDC_PER_USDC,
  parseUsdcToMicro,
} from "@/lib/format";

export {
  formatMicroUsdc,
  isValidEthAddress,
  MICRO_USDC_PER_USDC,
  parseUsdcToMicro,
};

export const VALID_TOPIC_TYPES = [
  "domain",
  "board",
  "meme",
  "place",
  "market",
  "podcast",
  "star",
  "tx",
  "topic",
] as const;

export type PrizePoolTopicType = (typeof VALID_TOPIC_TYPES)[number];
export type PayoutChain = "solana" | "ethereum";

export const DEFAULT_DAILY_DISTRIBUTION_BPS = 100; // 1.00% per day
export const DEFAULT_TOP_N = 30;
/** Standard 96.5% pool / 3.5% protocol fee split for board prize pool contributions. */
export const PRIZE_POOL_SHARE_BPS = 9650;
export const PRIZE_POOL_FEE_BPS = 350;

export function splitPrizePoolContribution(totalMicroUsdc: bigint): {
  poolMicroUsdc: bigint;
  protocolFeeMicroUsdc: bigint;
} {
  const poolMicroUsdc = (totalMicroUsdc * BigInt(PRIZE_POOL_SHARE_BPS)) / BigInt(10_000);
  const protocolFeeMicroUsdc = totalMicroUsdc - poolMicroUsdc;
  return { poolMicroUsdc, protocolFeeMicroUsdc };
}

/** Minimum pool balance ($1.00 USDC) required before daily 1% payouts activate. */
export const MIN_POOL_DISTRIBUTION_MICRO_USDC = BigInt(1_000_000);
/** Minimum donation ($0.01 USDC) to prevent dust spam (M-V4-22). */
export const MIN_DONATION_MICRO_USDC = BigInt(10_000);
/** Minimum Solana donation ($1.00 USDC) before server-paid on-chain vault forwarding triggers (M-V4-22). */
export const MIN_SOLANA_VAULT_FORWARD_MICRO_USDC = BigInt(1_000_000);
/** Minimum user claim threshold ($1 USDC on Solana, $10 USDC on Ethereum) to avoid dust gas waste. */
export const MIN_CLAIM_SOLANA_MICRO_USDC = BigInt(1_000_000);
export const MIN_CLAIM_ETH_MICRO_USDC = BigInt(10_000_000);

export const SOLANA_USDC_MINT =
  process.env.NEXT_PUBLIC_SOLANA_USDC_MINT?.trim() ||
  "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

export const ETH_USDC_ADDRESS = (
  process.env.NEXT_PUBLIC_ETH_USDC_ADDRESS?.trim() ||
  "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48"
).toLowerCase();

export const ETH_PRIZE_CHAIN_ID = (() => {
  const raw = Number(process.env.NEXT_PUBLIC_ETH_PRIZE_CHAIN_ID ?? "1");
  return Number.isInteger(raw) && raw > 0 ? raw : 1;
})();

export function getSolanaSplitterProgramId(): string | null {
  const id = process.env.NEXT_PUBLIC_SOLANA_PRIZE_SPLITTER_PROGRAM_ID?.trim();
  if (!id || id === "11111111111111111111111111111111") return null;
  return isValidSolanaAddress(id) ? id : null;
}

/** Dedicated Protocol Revenue Privy Server Wallets (3.5% protocol fee — strictly separate from user Prize Pool reserves). */
export const DEFAULT_SOLANA_FEE_ADDRESS =
  "Dm3ywfEchC8CRdrvDhDe84HQC397gNjnQ7kCe8NrywSD";
export const DEFAULT_ETH_FEE_ADDRESS =
  "0x90eA7D9735bD84Efb4F1153C012277ad6D9c95b8";

export function getSolanaPrizeTreasuryAddress(): string {
  const envAddr = process.env.NEXT_PUBLIC_SOLANA_PRIZE_TREASURY_ADDRESS?.trim();
  if (envAddr && isValidSolanaAddress(envAddr)) return envAddr;
  return DOMAIN_MINT_RECIPIENT;
}

export function getSolanaFeeAddress(): string {
  const envAddr = process.env.NEXT_PUBLIC_SOLANA_FEE_ADDRESS?.trim();
  if (envAddr && isValidSolanaAddress(envAddr)) return envAddr;
  return DEFAULT_SOLANA_FEE_ADDRESS;
}

export const DEFAULT_ETH_PRIZE_TREASURY_ADDRESS =
  "0x9B67fE40E2b4CEC4922c7A9186fd3D621021E219";

export function getEthPrizeTreasuryAddress(): string {
  const envAddr = process.env.NEXT_PUBLIC_ETH_PRIZE_TREASURY_ADDRESS?.trim();
  if (envAddr && isValidEthAddress(envAddr)) return envAddr;
  return DEFAULT_ETH_PRIZE_TREASURY_ADDRESS;
}

export function getEthFeeAddress(): string {
  const envAddr = process.env.NEXT_PUBLIC_ETH_FEE_ADDRESS?.trim();
  if (envAddr && isValidEthAddress(envAddr)) return envAddr;
  return DEFAULT_ETH_FEE_ADDRESS;
}

export function getEthPrizeFactoryAddress(): string | null {
  const envAddr = process.env.NEXT_PUBLIC_ETH_PRIZE_FACTORY_ADDRESS?.trim();
  if (envAddr && isValidEthAddress(envAddr)) return envAddr;
  return null;
}

export function isValidTopicType(value: string): value is PrizePoolTopicType {
  return (VALID_TOPIC_TYPES as readonly string[]).includes(value);
}

export function isValidPayoutChain(value: string): value is PayoutChain {
  return value === "solana" || value === "ethereum";
}

export function isValidSolanaAddress(addr: string): boolean {
  try {
    const pk = new PublicKey(addr.trim());
    return pk.toBase58() === addr.trim();
  } catch {
    return false;
  }
}

export function normalizeTopicKey(topicType: PrizePoolTopicType, rawKey: string): string {
  const trimmed = rawKey.trim();
  if (topicType === "domain") return trimmed.toLowerCase().replace(/^www\./, "");
  if (topicType === "board") return trimmed.toLowerCase();
  return trimmed;
}

export function computeTopicHash(topicType: string, topicKey: string): Buffer {
  return crypto
    .createHash("sha256")
    .update(`comment-protocol:pool:v1:${topicType}:${topicKey}`)
    .digest();
}

export function deriveSolanaPoolAddresses(topicType: string, topicKey: string): {
  splitterPda: string | null;
  reserveAuthorityPda: string | null;
  reserveUsdcAta: string;
  splitterUsdcAta: string | null;
} {
  const programIdStr = getSolanaSplitterProgramId();
  const usdcMint = new PublicKey(SOLANA_USDC_MINT);

  if (!programIdStr) {
    const treasury = new PublicKey(getSolanaPrizeTreasuryAddress());
    const treasuryAta = getAssociatedTokenAddressSync(usdcMint, treasury, true);
    return {
      splitterPda: null,
      reserveAuthorityPda: treasury.toBase58(),
      reserveUsdcAta: treasuryAta.toBase58(),
      splitterUsdcAta: null,
    };
  }

  const programId = new PublicKey(programIdStr);
  const hash = computeTopicHash(topicType, topicKey);
  const [splitterPda] = PublicKey.findProgramAddressSync(
    [Buffer.from("splitter"), hash],
    programId
  );
  const [reserveAuthorityPda] = PublicKey.findProgramAddressSync(
    [Buffer.from("reserve"), hash],
    programId
  );
  const reserveUsdcAta = getAssociatedTokenAddressSync(usdcMint, reserveAuthorityPda, true);
  const splitterUsdcAta = getAssociatedTokenAddressSync(usdcMint, splitterPda, true);

  return {
    splitterPda: splitterPda.toBase58(),
    reserveAuthorityPda: reserveAuthorityPda.toBase58(),
    reserveUsdcAta: reserveUsdcAta.toBase58(),
    splitterUsdcAta: splitterUsdcAta.toBase58(),
  };
}

export function microUsdcToCents(micro: bigint): number {
  const cents = micro / BigInt(10000);
  if (cents > BigInt(Number.MAX_SAFE_INTEGER)) return Number.MAX_SAFE_INTEGER;
  return Number(cents);
}

/** Daily distribution cutoff: 08:00 UTC = 3:00 AM EST / 12:00 AM (Midnight) PST. */
export const DAILY_CUTOFF_UTC_HOUR = 8;
const PST_OFFSET_MS = DAILY_CUTOFF_UTC_HOUR * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Returns the active PST day window (`[since, until)`) whose cutoff is 08:00 UTC
 * (3:00 AM EST / Midnight PST), used for the live "Today's Top 30" leaderboard.
 */
export function getCurrentDailyWindow(now = new Date()): {
  epochDate: string;
  since: Date;
  until: Date;
} {
  const shiftedMs = now.getTime() - PST_OFFSET_MS;
  const startOfPstDayMs = Math.floor(shiftedMs / DAY_MS) * DAY_MS;
  const since = new Date(startOfPstDayMs + PST_OFFSET_MS);
  const until = new Date(startOfPstDayMs + DAY_MS + PST_OFFSET_MS);
  const epochDate = new Date(startOfPstDayMs).toISOString().slice(0, 10);
  return { epochDate, since, until };
}

/**
 * Returns the just-completed 24-hour PST day window to settle when the
 * 08:00 UTC (3:00 AM EST / Midnight PST) daily cron runs.
 * Uses a +60s early-fire tolerance and steps back one full 24h day so whether
 * Vercel Cron fires slightly early (07:59:30 UTC), on time (08:00:19 UTC),
 * several minutes late (08:05 UTC), or on a manual retry hours later, it always
 * settles the exact 24-hour window that just closed.
 */
export function getCompletedDailyWindow(now = new Date()): {
  epochDate: string;
  since: Date;
  until: Date;
} {
  const current = getCurrentDailyWindow(new Date(now.getTime() + 60_000));
  const until = current.since;
  const since = new Date(until.getTime() - DAY_MS);
  const epochDate = new Date(since.getTime() - PST_OFFSET_MS)
    .toISOString()
    .slice(0, 10);
  return { epochDate, since, until };
}

/**
 * Returns the exact 24-hour PST day window `[since, until)` for an explicit
 * `YYYY-MM-DD` epochDate (08:00 UTC on `epochDate` to 08:00 UTC next day).
 * Returns `null` if `epochDate` is not a valid `YYYY-MM-DD` calendar date.
 */
export function getDailyWindowForEpochDate(epochDate: string): {
  epochDate: string;
  since: Date;
  until: Date;
} | null {
  const trimmed = epochDate.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const startOfDayMs = Date.UTC(year, month - 1, day);
  const check = new Date(startOfDayMs);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  const since = new Date(startOfDayMs + PST_OFFSET_MS);
  const until = new Date(startOfDayMs + DAY_MS + PST_OFFSET_MS);
  return { epochDate: trimmed, since, until };
}

export function getUtcEpochDate(now = new Date()): string {
  return getCompletedDailyWindow(now).epochDate;
}
