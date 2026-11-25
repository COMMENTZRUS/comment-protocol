import { prisma } from "@/lib/prisma";
import { displayTitle, type KalshiMarketJson } from "@/lib/kalshi-public";

const TICKER_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/;
const MAX_FIELD_LEN = 256;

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
  const rawTitle = snapshot
    ? displayTitle({
        ticker: t,
        event_ticker: (snapshot.event_ticker ?? "").slice(0, MAX_FIELD_LEN),
        yes_sub_title: (snapshot.yes_sub_title ?? "").slice(0, MAX_FIELD_LEN),
        no_sub_title: (snapshot.no_sub_title ?? "").slice(0, MAX_FIELD_LEN),
      })
    : t;
  const title = rawTitle.trim().slice(0, MAX_FIELD_LEN) || t;
  const eventTicker = (snapshot?.event_ticker?.trim() ?? "").slice(0, MAX_FIELD_LEN);

  return prisma.kalshiMarket.upsert({
    where: { ticker: t },
    create: {
      ticker: t,
      title,
      eventTicker,
    },
    update: {},
  });
}
