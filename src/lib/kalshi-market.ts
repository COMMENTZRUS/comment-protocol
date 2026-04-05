import { prisma } from "@/lib/prisma";
import { displayTitle, type KalshiMarketJson } from "@/lib/kalshi-public";

const TICKER_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/;

export function isValidKalshiTicker(raw: string): boolean {
  const t = raw.trim();
  return TICKER_RE.test(t);
}

export async function ensureKalshiMarket(
  ticker: string,
  snapshot?: Pick<KalshiMarketJson, "yes_sub_title" | "no_sub_title" | "event_ticker">
) {
  const t = ticker.trim();
  if (!isValidKalshiTicker(t)) {
    throw new Error("Invalid market ticker");
  }
  const title = snapshot
    ? displayTitle({
        ticker: t,
        event_ticker: snapshot.event_ticker ?? "",
        yes_sub_title: snapshot.yes_sub_title,
        no_sub_title: snapshot.no_sub_title,
      })
    : t;
  const eventTicker = snapshot?.event_ticker?.trim() ?? "";

  return prisma.kalshiMarket.upsert({
    where: { ticker: t },
    create: {
      ticker: t,
      title,
      eventTicker,
    },
    update: {
      ...(title && title !== t ? { title } : {}),
      ...(eventTicker ? { eventTicker } : {}),
    },
  });
}
