import { NextRequest, NextResponse } from "next/server";
import {
  displayTitle,
  dollarsToCentsLabel,
  kalshiGetMarkets,
} from "@/lib/kalshi-public";
import { isValidKalshiTicker } from "@/lib/kalshi-market";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const ticker = (req.nextUrl.searchParams.get("ticker") ?? "").trim();
  if (!isValidKalshiTicker(ticker)) {
    return NextResponse.json({ error: "Invalid ticker" }, { status: 400 });
  }

  try {
    const page = await kalshiGetMarkets({
      tickers: ticker,
      limit: "5",
    });
    const m = page.markets?.[0];
    if (!m) {
      return NextResponse.json({ error: "Market not found" }, { status: 404 });
    }
    return NextResponse.json({
      ticker: m.ticker,
      event_ticker: m.event_ticker,
      title: displayTitle(m),
      yes_sub_title: m.yes_sub_title,
      no_sub_title: m.no_sub_title,
      yes_bid: dollarsToCentsLabel(m.yes_bid_dollars),
      yes_ask: dollarsToCentsLabel(m.yes_ask_dollars),
      no_bid: dollarsToCentsLabel(m.no_bid_dollars),
      no_ask: dollarsToCentsLabel(m.no_ask_dollars),
      last: dollarsToCentsLabel(m.last_price_dollars),
      close_time: m.close_time,
      rules_primary: m.rules_primary ?? "",
    });
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : "Kalshi request failed";
    return NextResponse.json({ error: msg }, { status: 502 });
  }
}
