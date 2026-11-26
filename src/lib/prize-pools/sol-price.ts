/**
 * Multi-source median SOL/USD spot price oracle (client- and server-safe).
 * Fails closed if no fresh quote (or <= 15m stale cache) is available — never falls back to a hardcoded price.
 */

export class SolPriceUnavailableError extends Error {
  constructor(message = "Live SOL/USD price feed is temporarily unavailable.") {
    super(message);
    this.name = "SolPriceUnavailableError";
  }
}

const MIN_VALID_SOL_USD = 1;
const MAX_VALID_SOL_USD = 100_000;
const FRESH_TTL_MS = 5 * 60 * 1000; // 5 minutes
const MAX_STALE_TTL_MS = 15 * 60 * 1000; // 15 minutes hard ceiling
const SOURCE_TIMEOUT_MS = 4_000;

let cachedSolPrice: { usd: number; fetchedAt: number } | null = null;

function isValidPrice(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= MIN_VALID_SOL_USD &&
    value <= MAX_VALID_SOL_USD
  );
}

async function fetchCoinGeckoSolUsd(): Promise<number | null> {
  const res = await fetch(
    "https://api.coingecko.com/api/v3/simple/price?ids=solana&vs_currencies=usd",
    { cache: "no-store", signal: AbortSignal.timeout(SOURCE_TIMEOUT_MS) }
  );
  if (!res.ok) return null;
  const j = (await res.json()) as { solana?: { usd?: unknown } };
  const p = Number(j?.solana?.usd);
  return isValidPrice(p) ? p : null;
}

async function fetchCoinbaseSolUsd(): Promise<number | null> {
  const res = await fetch("https://api.coinbase.com/v2/prices/SOL-USD/spot", {
    cache: "no-store",
    signal: AbortSignal.timeout(SOURCE_TIMEOUT_MS),
  });
  if (!res.ok) return null;
  const j = (await res.json()) as { data?: { amount?: unknown } };
  const p = Number(j?.data?.amount);
  return isValidPrice(p) ? p : null;
}

async function fetchKrakenSolUsd(): Promise<number | null> {
  const res = await fetch(
    "https://api.kraken.com/0/public/Ticker?pair=SOLUSD",
    { cache: "no-store", signal: AbortSignal.timeout(SOURCE_TIMEOUT_MS) }
  );
  if (!res.ok) return null;
  const j = (await res.json()) as {
    result?: Record<string, { c?: unknown[] }>;
  };
  const pairObj = j?.result ? Object.values(j.result)[0] : undefined;
  const p = Number(pairObj?.c?.[0]);
  return isValidPrice(p) ? p : null;
}

function computeMedian(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid];
  }
  return (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Fetches live SOL/USD price from multiple independent public exchanges in parallel,
 * computes the median of valid in-bounds quotes, caches up to 5m (max 15m stale on transient outage),
 * and fails closed by throwing SolPriceUnavailableError when no fresh quote is available.
 */
export async function fetchSolUsdPrice(): Promise<number> {
  const now = Date.now();
  if (cachedSolPrice && now - cachedSolPrice.fetchedAt < FRESH_TTL_MS) {
    return cachedSolPrice.usd;
  }

  const settled = await Promise.allSettled([
    fetchCoinGeckoSolUsd(),
    fetchCoinbaseSolUsd(),
    fetchKrakenSolUsd(),
  ]);

  const quotes: number[] = [];
  for (const r of settled) {
    if (r.status === "fulfilled" && isValidPrice(r.value)) {
      quotes.push(r.value);
    }
  }

  if (quotes.length > 0) {
    // When exactly 2 quotes diverge wildly (> 30%), reject as anomalous unless stale cache is valid
    if (quotes.length === 2) {
      const [low, high] = quotes[0] <= quotes[1] ? [quotes[0], quotes[1]] : [quotes[1], quotes[0]];
      if (high / low > 1.3) {
        if (cachedSolPrice && now - cachedSolPrice.fetchedAt <= MAX_STALE_TTL_MS) {
          return cachedSolPrice.usd;
        }
        throw new SolPriceUnavailableError("SOL/USD price feeds diverged beyond safety threshold.");
      }
    }

    const median = computeMedian(quotes);
    cachedSolPrice = { usd: median, fetchedAt: now };
    return median;
  }

  // Bounded stale cache fallback (strictly <= 15 minutes)
  if (cachedSolPrice && now - cachedSolPrice.fetchedAt <= MAX_STALE_TTL_MS) {
    return cachedSolPrice.usd;
  }

  throw new SolPriceUnavailableError(
    "Unable to obtain a fresh SOL/USD price quote from any oracle source."
  );
}
