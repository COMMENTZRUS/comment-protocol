import { NextRequest, NextResponse } from "next/server";
import {
  displayTitle,
  kalshiGetMarkets,
  type KalshiMarketJson,
} from "@/lib/kalshi-public";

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
  const q = (req.nextUrl.searchParams.get("q") ?? "").trim();
  const want = Math.min(
    Math.max(Number(req.nextUrl.searchParams.get("limit") ?? "40"), 1),
    80
  );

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
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : "Kalshi request failed";
    return NextResponse.json({ error: msg }, { status: 502 });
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
