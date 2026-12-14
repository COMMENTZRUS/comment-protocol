/**
 * Pure, client-safe formatting, parsing, and routing helpers shared by
 * Client Components, Server Components, and API routes.
 *
 * NOTE: Keep this module free of Node built-ins, Prisma, and `@solana/web3.js`.
 * Target is ES2017 — always use `BigInt(...)` instead of BigInt literals (`0n`).
 */

export const CANONICAL_SOLANA_USDC_MINT =
  "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

export const CANONICAL_ETH_USDC_CONTRACT =
  "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";

export const MICRO_USDC_PER_USDC = BigInt(1_000_000);

const MICRO_USDC_PER_CENT = BigInt(10_000);

function coerceToBigInt(value: bigint | string | number): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return BigInt(0);
    return BigInt(Math.trunc(value));
  }
  const trimmed = value.trim();
  if (!trimmed) return BigInt(0);
  try {
    return BigInt(trimmed);
  } catch {
    return BigInt(0);
  }
}

/**
 * Exact BigInt USDC formatter (6 decimal micro-USDC units).
 * - `"exact"` (default): shows sub-cent decimals (e.g. `$0.0005`), matching `prize-pools/config.ts`.
 * - `"lessThanCent"`: shows `<$0.01` (or `-<$0.01`) for non-zero sub-cent amounts.
 */
export function formatMicroUsdc(
  micro: bigint | string | number,
  opts?: { subCentMode?: "exact" | "lessThanCent" }
): string {
  const raw = coerceToBigInt(micro);
  const neg = raw < BigInt(0);
  const abs = neg ? -raw : raw;
  const whole = abs / MICRO_USDC_PER_USDC;
  const frac = abs % MICRO_USDC_PER_USDC;
  const cents = frac / MICRO_USDC_PER_CENT;
  const subCents = frac % MICRO_USDC_PER_CENT;

  if (whole === BigInt(0) && cents === BigInt(0) && subCents > BigInt(0)) {
    if (opts?.subCentMode === "lessThanCent") {
      return `${neg ? "-" : ""}<$0.01`;
    }
    const dec = frac.toString().padStart(6, "0").replace(/0+$/, "");
    return `${neg ? "-" : ""}$0.${dec}`;
  }

  const wholeFormatted = whole.toLocaleString("en-US");
  return `${neg ? "-" : ""}$${wholeFormatted}.${cents.toString().padStart(2, "0")}`;
}

/**
 * Exact string-based USDC -> micro-USDC (6 decimals) parser with zero float drift.
 * By default requires strictly positive amounts (`>= BigInt(1)`), overridable via `opts.minMicro`.
 */
export function parseUsdcToMicro(
  input: string | number,
  opts?: { minMicro?: bigint; maxMicro?: bigint }
): bigint | null {
  if (typeof input === "number" && !Number.isFinite(input)) return null;
  const str = String(input).trim().replace(/[$,\s]/g, "");
  if (!/^\d+(\.\d{1,6})?$/.test(str)) return null;
  const [whole, frac = ""] = str.split(".");
  const paddedFrac = frac.padEnd(6, "0");
  try {
    const value = BigInt(whole) * MICRO_USDC_PER_USDC + BigInt(paddedFrac);
    const minMicro = opts?.minMicro ?? BigInt(1);
    if (value < minMicro) return null;
    if (opts?.maxMicro !== undefined && value > opts.maxMicro) return null;
    return value;
  } catch {
    return null;
  }
}

/**
 * Exact BigInt floor-to-N-decimals (default 2) USDC string suitable for pre-filling
 * numeric inputs without ever rounding UP past the user's available balance.
 */
export function formatMicroUsdcInput(micro: bigint, decimals = 2): string {
  const safeMicro = micro > BigInt(0) ? micro : BigInt(0);
  const d = Math.max(0, Math.min(6, Math.trunc(decimals)));
  if (d === 0) {
    return (safeMicro / MICRO_USDC_PER_USDC).toString();
  }
  const scale = BigInt(10 ** (6 - d));
  const units = safeMicro / scale;
  const divisor = BigInt(10 ** d);
  const whole = units / divisor;
  const frac = units % divisor;
  return `${whole.toString()}.${frac.toString().padStart(d, "0")}`;
}

export function isValidEthAddress(addr: string): boolean {
  return /^0x[0-9a-fA-F]{40}$/.test(addr.trim());
}

export function shortAddr(
  addr: string,
  head = 6,
  tail = 4,
  minLen = 12
): string {
  if (addr.length <= minLen) return addr;
  const prefix = head > 0 ? addr.slice(0, head) : "";
  const suffix = tail > 0 ? addr.slice(-tail) : "";
  return `${prefix}…${suffix}`;
}

export function pctFromBps(bps: number): string {
  return (bps / 100).toLocaleString("en-US", {
    minimumFractionDigits: 0,
    maximumFractionDigits: 2,
  });
}

export function topicHref(
  topicType: string,
  topicKey: string,
  fallback = "/"
): string {
  switch (topicType) {
    case "domain":
      return `/thread/${encodeURIComponent(topicKey)}`;
    case "meme":
      return `/memes?meme=${encodeURIComponent(topicKey)}`;
    case "market":
      return `/markets?ticker=${encodeURIComponent(topicKey)}`;
    case "podcast":
      return `/podcasts?id=${encodeURIComponent(topicKey)}`;
    case "star":
      return `/stars?oid=${encodeURIComponent(topicKey)}`;
    case "place": {
      const [lat, lng] = topicKey.split(",");
      return lat && lng
        ? `/locations?lat=${encodeURIComponent(lat)}&lng=${encodeURIComponent(lng)}`
        : "/locations";
    }
    case "tx": {
      const [chainId, hash] = topicKey.split(":");
      return chainId && hash
        ? `/txs?chain=${encodeURIComponent(chainId)}&hash=${encodeURIComponent(hash)}`
        : "/txs";
    }
    case "topic":
      return `/pools?topicType=topic&topicKey=${encodeURIComponent(topicKey)}`;
    default:
      return fallback;
  }
}
