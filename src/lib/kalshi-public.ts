/**
 * Kalshi Trade API v2 (public market data — no auth required for read endpoints).
 * @see https://docs.kalshi.com/
 */

const DEFAULT_BASE = "https://api.elections.kalshi.com/trade-api/v2";

export function getKalshiApiBase(): string {
  return process.env.KALSHI_API_BASE?.trim() || DEFAULT_BASE;
}

export type KalshiMarketJson = {
  ticker: string;
  event_ticker: string;
  market_type?: string;
  yes_sub_title: string;
  no_sub_title: string;
  status?: string;
  yes_bid_dollars?: string;
  yes_ask_dollars?: string;
  no_bid_dollars?: string;
  no_ask_dollars?: string;
  last_price_dollars?: string;
  open_time?: string;
  close_time?: string;
  latest_expiration_time?: string;
  volume_24h_fp?: string;
  rules_primary?: string;
};

type GetMarketsResponse = {
  markets?: KalshiMarketJson[];
  cursor?: string;
};

export async function kalshiGetMarkets(
  searchParams: Record<string, string | undefined>
): Promise<GetMarketsResponse> {
  const base = getKalshiApiBase();
  const u = new URL(`${base}/markets`);
  for (const [k, v] of Object.entries(searchParams)) {
    if (v !== undefined && v !== "") u.searchParams.set(k, v);
  }
  const res = await fetch(u.toString(), {
    headers: { Accept: "application/json" },
    cache: "no-store",
  });
  if (!res.ok) {
    const t = await res.text().catch(() => "");
    throw new Error(`Kalshi markets error ${res.status}: ${t.slice(0, 200)}`);
  }
  return (await res.json()) as GetMarketsResponse;
}

export function displayTitle(m: KalshiMarketJson): string {
  const y = m.yes_sub_title?.trim();
  const n = m.no_sub_title?.trim();
  if (y && n) return `${y} vs ${n}`;
  return y || n || m.ticker;
}

export function dollarsToCentsLabel(d: string | undefined): string {
  if (d == null || d === "") return "—";
  const n = Number.parseFloat(d);
  if (!Number.isFinite(n)) return d;
  return `${Math.round(n * 100)}¢`;
}
