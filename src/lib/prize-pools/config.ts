import crypto from "node:crypto";
import { PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { DOMAIN_MINT_RECIPIENT } from "@/lib/domain-mint-payment";
import { normalizeHostnameInput } from "@/lib/hostname";

export const VALID_TOPIC_TYPES = [
  "domain",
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
export const MICRO_USDC_PER_USDC = BigInt(1000000);
export const MAX_POOL_LABEL_LENGTH = 120;
export const MAX_TOPIC_KEY_LENGTH = 256;
export const PG_INT4_MAX = 2_147_483_647;

/** Minimum pool balance ($100 USDC) required before daily 1% payouts activate. */
export const MIN_POOL_DISTRIBUTION_MICRO_USDC = BigInt(100_000_000);
/** Minimum user claim threshold ($1 USDC on Solana, $10 USDC on Ethereum) to avoid dust gas waste. */
export const MIN_CLAIM_SOLANA_MICRO_USDC = BigInt(1_000_000);
export const MIN_CLAIM_ETH_MICRO_USDC = BigInt(10_000_000);

/** Max deposit tx age (30 minutes) to prevent historical tx replay. */
export const MAX_DEPOSIT_TX_AGE_SEC = 30 * 60;

/** Minimum EVM block confirmations before crediting a deposit (default 6 on mainnet). */
export const DEFAULT_ETH_MIN_CONFIRMATIONS = 6;

export const SOLANA_USDC_MINT =
  process.env.SOLANA_USDC_MINT?.trim() ||
  process.env.NEXT_PUBLIC_SOLANA_USDC_MINT?.trim() ||
  "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

export const ETH_USDC_ADDRESS = (
  process.env.ETH_USDC_ADDRESS?.trim() ||
  process.env.NEXT_PUBLIC_ETH_USDC_ADDRESS?.trim() ||
  "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48"
).toLowerCase();

export const ETH_PRIZE_CHAIN_ID = (() => {
  const raw = Number(
    process.env.ETH_PRIZE_CHAIN_ID ??
      process.env.NEXT_PUBLIC_ETH_PRIZE_CHAIN_ID ??
      "1"
  );
  return Number.isInteger(raw) && raw > 0 ? raw : 1;
})();

export function getEthMinConfirmations(): number {
  const raw = Number(process.env.ETH_PRIZE_MIN_CONFIRMATIONS ?? String(DEFAULT_ETH_MIN_CONFIRMATIONS));
  if (Number.isInteger(raw) && raw >= 1 && raw <= 256) {
    return raw;
  }
  return DEFAULT_ETH_MIN_CONFIRMATIONS;
}

export function getSolanaSplitterProgramId(): string | null {
  const id =
    process.env.SOLANA_PRIZE_SPLITTER_PROGRAM_ID?.trim() ||
    process.env.NEXT_PUBLIC_SOLANA_PRIZE_SPLITTER_PROGRAM_ID?.trim();
  if (!id || id === "11111111111111111111111111111111") return null;
  return isValidSolanaAddress(id) ? id : null;
}

export function getSolanaPrizeTreasuryAddress(): string {
  const envAddr =
    process.env.SOLANA_PRIZE_TREASURY_ADDRESS?.trim() ||
    process.env.NEXT_PUBLIC_SOLANA_PRIZE_TREASURY_ADDRESS?.trim();
  if (envAddr && isValidSolanaAddress(envAddr)) return envAddr;
  return DOMAIN_MINT_RECIPIENT;
}

export function getEthPrizeTreasuryAddress(): string | null {
  const envAddr =
    process.env.ETH_PRIZE_TREASURY_ADDRESS?.trim() ||
    process.env.NEXT_PUBLIC_ETH_PRIZE_TREASURY_ADDRESS?.trim();
  if (envAddr && isValidEthAddress(envAddr)) return envAddr.toLowerCase();
  return null;
}

export function getEthPrizeFactoryAddress(): string | null {
  const envAddr =
    process.env.ETH_PRIZE_FACTORY_ADDRESS?.trim() ||
    process.env.NEXT_PUBLIC_ETH_PRIZE_FACTORY_ADDRESS?.trim();
  if (envAddr && isValidEthAddress(envAddr)) return envAddr.toLowerCase();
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
    const trimmed = addr.trim();
    const pk = new PublicKey(trimmed);
    return pk.toBase58() === trimmed;
  } catch {
    return false;
  }
}

export function isValidSolanaSignature(sig: string): boolean {
  return /^[1-9A-HJ-NP-Za-km-z]{64,100}$/.test(sig.trim());
}

export function isValidEthAddress(addr: string): boolean {
  return /^0x[0-9a-fA-F]{40}$/.test(addr.trim());
}

/**
 * Canonicalizes an Ethereum transaction hash to strict lowercase `^0x[0-9a-f]{64}$`.
 * Returns null if invalid.
 */
export function normalizeEthTxHash(raw: string): string | null {
  const lower = raw.trim().toLowerCase();
  return /^0x[0-9a-f]{64}$/.test(lower) ? lower : null;
}

const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/g;

/**
 * Strips ASCII control characters, normalizes whitespace, and caps display labels at 120 chars.
 */
export function sanitizePoolLabel(
  raw: string | undefined | null,
  fallback: string
): string {
  const clean = (raw ?? "")
    .replace(CONTROL_CHARS_RE, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_POOL_LABEL_LENGTH);
  if (clean) return clean;
  return fallback
    .replace(CONTROL_CHARS_RE, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_POOL_LABEL_LENGTH);
}

/**
 * Multi-tenant / public-suffix domains where subdomain rollup MUST NOT occur.
 */
export const MULTI_TENANT_OR_PUBLIC_SUFFIX_DOMAINS = new Set([
  "co.uk",
  "org.uk",
  "ac.uk",
  "gov.uk",
  "com.au",
  "net.au",
  "org.au",
  "co.jp",
  "ne.jp",
  "or.jp",
  "com.br",
  "com.cn",
  "com.mx",
  "co.in",
  "co.nz",
  "co.za",
  "co.kr",
  "com.sg",
  "com.hk",
  "com.tw",
  "github.io",
  "gitlab.io",
  "vercel.app",
  "netlify.app",
  "pages.dev",
  "workers.dev",
  "blogspot.com",
  "wordpress.com",
  "medium.com",
  "substack.com",
  "tumblr.com",
  "herokuapp.com",
  "firebaseapp.com",
  "web.app",
  "fly.dev",
  "railway.app",
  "onrender.com",
  "azurewebsites.net",
  "cloudfront.net",
  "s3.amazonaws.com",
  "appspot.com",
]);

/**
 * Validates and canonicalizes a prize pool topicKey. Returns null when malformed:
 * - Rejects control chars, empty strings, or overly long keys (> 256).
 * - For `domain`: normalizes hostname, strips leading `www.`, rejects bare TLDs/single-label hosts.
 * - For `tx`: lowercases `0x...` EVM hashes (`chainId:0x...` or bare `0x...`).
 */
export function parseTopicKey(
  topicType: PrizePoolTopicType,
  rawKey: string
): string | null {
  if (typeof rawKey !== "string") return null;
  if (CONTROL_CHARS_RE.test(rawKey)) return null;
  const trimmed = rawKey.trim();
  if (!trimmed || trimmed.length > MAX_TOPIC_KEY_LENGTH) return null;

  if (topicType === "domain") {
    const normalized = normalizeHostnameInput(trimmed);
    if (!normalized) return null;
    const withoutWww = normalized.replace(/^www\./, "");
    // Re-validate after stripping www. so "www.com" cannot collapse to bare TLD "com"
    const canonical = normalizeHostnameInput(withoutWww);
    if (!canonical || !canonical.includes(".")) return null;
    return canonical;
  }

  if (topicType === "tx") {
    if (trimmed.includes(":")) {
      const colonIdx = trimmed.indexOf(":");
      const chainPart = trimmed.slice(0, colonIdx).trim();
      const hashPart = trimmed.slice(colonIdx + 1).trim();
      const chainId = Number(chainPart);
      if (!Number.isInteger(chainId) || chainId <= 0 || !hashPart) {
        return null;
      }
      if (/^0x/i.test(hashPart)) {
        const lowerHash = normalizeEthTxHash(hashPart);
        return lowerHash ? `${chainId}:${lowerHash}` : null;
      }
      return `${chainId}:${hashPart}`;
    }
    if (/^0x/i.test(trimmed)) {
      return normalizeEthTxHash(trimmed);
    }
    return trimmed;
  }

  return trimmed;
}

export function normalizeTopicKey(
  topicType: PrizePoolTopicType,
  rawKey: string
): string {
  const parsed = parseTopicKey(topicType, rawKey);
  if (parsed) return parsed;
  const cleaned = rawKey.replace(CONTROL_CHARS_RE, "").trim().slice(0, MAX_TOPIC_KEY_LENGTH);
  if (topicType === "domain") {
    return cleaned.toLowerCase().replace(/^www\./, "");
  }
  if (topicType === "tx" && /^0x/i.test(cleaned)) {
    return cleaned.toLowerCase();
  }
  return cleaned;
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

  return {
    splitterPda: splitterPda.toBase58(),
    reserveAuthorityPda: reserveAuthorityPda.toBase58(),
    reserveUsdcAta: reserveUsdcAta.toBase58(),
  };
}

/** Exact string-based USDC -> micro-USDC (6 decimals) parser with zero float drift. */
export function parseUsdcToMicro(input: string | number): bigint | null {
  const str = String(input).trim().replace(/[$,\s]/g, "");
  if (!/^\d+(\.\d{1,6})?$/.test(str)) return null;
  const [whole, frac = ""] = str.split(".");
  const paddedFrac = frac.padEnd(6, "0");
  try {
    const value = BigInt(whole) * MICRO_USDC_PER_USDC + BigInt(paddedFrac);
    return value > BigInt(0) ? value : null;
  } catch {
    return null;
  }
}

export function formatMicroUsdc(micro: bigint | string | number): string {
  const raw = typeof micro === "bigint" ? micro : BigInt(micro);
  const neg = raw < BigInt(0);
  const abs = neg ? -raw : raw;
  const whole = abs / MICRO_USDC_PER_USDC;
  const frac = abs % MICRO_USDC_PER_USDC;
  const cents = frac / BigInt(10000);
  const subCents = frac % BigInt(10000);

  const wholeFormatted = whole.toLocaleString("en-US");
  if (whole === BigInt(0) && cents === BigInt(0) && subCents > BigInt(0)) {
    const dec = frac.toString().padStart(6, "0").replace(/0+$/, "");
    return `${neg ? "-" : ""}$0.${dec}`;
  }
  return `${neg ? "-" : ""}$${wholeFormatted}.${cents.toString().padStart(2, "0")}`;
}

/**
 * Converts micro-USDC to integer cents, clamped strictly to [0, PG_INT4_MAX]
 * so PostgreSQL INT4 columns (e.g. RewardPool.prizePoolCents) can never overflow.
 */
export function microUsdcToCents(micro: bigint): number {
  if (micro <= BigInt(0)) return 0;
  const cents = micro / BigInt(10000);
  if (cents > BigInt(PG_INT4_MAX)) return PG_INT4_MAX;
  return Number(cents);
}

export function getUtcEpochDate(now = new Date()): string {
  return now.toISOString().slice(0, 10);
}
