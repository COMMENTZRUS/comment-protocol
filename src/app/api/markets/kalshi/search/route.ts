import { NextRequest, NextResponse } from "next/server";
import {
  displayTitle,
  kalshiGetMarkets,
  type KalshiMarketJson,
} from "@/lib/kalshi-public";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";

const MAX_SCAN = 500;
const PAGE_LIMIT = "200";

function matchesQuery(m: KalshiMarketJson, q: string): boolean {
  const n = q.trim().toLowerCase();
  if (!n) return true;
  const parts = n.split(/\s+/).filter(Boolean);
  const hay = [
    m.ticker,
    m.event_ticker,
    m.yes_sub_title,
    m.no_sub_title,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  return parts.every((p) => hay.includes(p));
}

export async function GET(req: NextRequest) {
  const rl = await checkRateLimit(`kalshi:search:${getClientIp(req)}`, 30, 60);
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds);
  }

  const q = (req.nextUrl.searchParams.get("q") ?? "").trim();
  if (q.length > 100) {
    return NextResponse.json({ error: "Query too long" }, { status: 400 });
  }
  const rawLimit = Number(req.nextUrl.searchParams.get("limit") ?? "40");
  const want = Number.isFinite(rawLimit)
    ? Math.min(Math.max(Math.trunc(rawLimit), 1), 80)
    : 40;

  const collected: KalshiMarketJson[] = [];
  let cursor: string | undefined;
  let scanned = 0;

  try {
    while (collected.length < want && scanned < MAX_SCAN) {
      const page = await kalshiGetMarkets({
        status: "open",
        mve_filter: "exclude",
        limit: PAGE_LIMIT,
        cursor,
      });
      const markets = page.markets ?? [];
      if (markets.length === 0) break;
      for (const m of markets) {
        scanned += 1;
        if (matchesQuery(m, q)) {
          collected.push(m);
          if (collected.length >= want) break;
        }
      }
      const next = page.cursor?.trim();
      if (!next || markets.length < Number(PAGE_LIMIT)) break;
      cursor = next;
      if (!q && collected.length >= want) break;
    }
  } catch {
    return NextResponse.json(
      { error: "Kalshi search temporarily unavailable" },
      { status: 502 }
    );
  }

  return NextResponse.json({
    markets: collected.map((m) => ({
      ticker: m.ticker,
      event_ticker: m.event_ticker,
      title: displayTitle(m),
      yes_sub_title: m.yes_sub_title,
      no_sub_title: m.no_sub_title,
      yes_bid_dollars: m.yes_bid_dollars,
      yes_ask_dollars: m.yes_ask_dollars,
      last_price_dollars: m.last_price_dollars,
      close_time: m.close_time,
    })),
  });
}
