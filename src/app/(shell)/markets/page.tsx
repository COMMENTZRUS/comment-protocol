import { SiteHeader } from "@/components/site-header";
import { AppShell } from "@/components/app-shell";
import { NavPills } from "@/components/nav-pills";
import { CommentThreadClient } from "@/components/comment-thread-client";
import { CommentForm } from "@/components/comment-form";
import { MarketsSearch } from "@/components/markets-search";
import { KalshiMarketPanel } from "@/components/kalshi-market-panel";
import { KalshiThreadStrip } from "@/components/context-thread-strip";
import { PrizePoolPanel } from "@/components/prize-pool-panel";
import { prisma } from "@/lib/prisma";
import { fetchScopedComments } from "@/lib/api-helpers";
import { isValidKalshiTicker } from "@/lib/kalshi-market";

export const dynamic = "force-dynamic";

export default async function MarketsPage({
  searchParams,
}: {
  searchParams: Promise<{ ticker?: string; reply?: string }>;
}) {
  const sp = await searchParams;
  const tickerRaw = typeof sp.ticker === "string" ? sp.ticker.trim() : "";
  const replyId =
    typeof sp.reply === "string" && sp.reply.length > 0 ? sp.reply : null;

  const ticker = isValidKalshiTicker(tickerRaw) ? tickerRaw : "";
  const invalidTicker = Boolean(tickerRaw) && !ticker;

  let tree: Awaited<ReturnType<typeof fetchScopedComments>>["tree"] = [];
  let parentId: string | null = null;
  let dbTitle = "";
  let dbEvent = "";
  let dbDegraded = false;

  if (ticker) {
    try {
      const km = await prisma.kalshiMarket.findUnique({
        where: { ticker },
      });
      if (km) {
        dbTitle = km.title;
        dbEvent = km.eventTicker;
        const scoped = await fetchScopedComments("kalshiMarketId", km.id);
        tree = scoped.tree;
        parentId =
          replyId && scoped.rows.some((r) => r.id === replyId) ? replyId : null;
      }
    } catch (e) {
      console.error("[MarketsPage] DB query failed:", e);
      dbDegraded = true;
    }
  }

  const threadContext = ticker
    ? ({ mode: "kalshi" as const, ticker })
    : null;

  return (
    <AppShell wide>
      <SiteHeader />
      <NavPills active="markets" />
      <div className="card">
        <h1 className="info-heading text-base">Markets</h1>
        <p className="info-text mt-2">
          Search <strong className="font-semibold">open</strong> contracts on{" "}
          <a
            href="https://kalshi.com/"
            className="font-semibold text-zinc-900 underline"
            target="_blank"
            rel="noreferrer"
          >
            Kalshi
          </a>{" "}
          (public API), pick an outcome, and discuss it here in HN-style threads —
          separate from domains, places, and stars.
        </p>
        <p className="info-text-secondary !mt-2 !text-zinc-600">
          Commentary only; not trading advice. Kalshi is a registered exchange — see
          their site for rules and eligibility.
        </p>
      </div>
      <div className="card p-4">
        <MarketsSearch />
      </div>

      {invalidTicker ? (
        <div className="card card-warn text-left">
          Invalid market ticker{" "}
          <span className="font-mono">{tickerRaw}</span>. Choose a result from search.
        </div>
      ) : null}

      {ticker && threadContext ? (
        <div className="card !bg-white !p-0 overflow-hidden">
          <KalshiThreadStrip
            ticker={ticker}
            title={dbTitle || ticker}
            eventTicker={dbEvent || undefined}
          />
          <PrizePoolPanel
            topicType="market"
            topicKey={ticker}
            label={dbTitle || ticker}
            embedded
          />
          <div className="grid gap-0 border-t-2 border-zinc-900 lg:grid-cols-2">
            <div className="border-b-2 border-zinc-900 bg-zinc-950 p-4 lg:border-b-0 lg:border-r-2">
              <h3 className="mb-3 text-xs font-bold uppercase tracking-wider text-zinc-400">
                Kalshi (live)
              </h3>
              <KalshiMarketPanel ticker={ticker} />
            </div>
            <div className="flex min-h-0 flex-col gap-3 bg-transparent p-3">
              <div className="flex-1 rounded-md border border-white/25 bg-black/25 px-4 py-4 backdrop-blur-[1px]">
                <h2 className="mb-3 text-xs font-bold uppercase tracking-wider text-zinc-300">
                  Discussion
                </h2>
                {dbDegraded ? (
                  <p className="mb-3 rounded border border-amber-300/60 bg-amber-950/60 px-3 py-2 text-xs text-amber-200">
                    Comments are temporarily unavailable. Please refresh in a moment.
                  </p>
                ) : null}
                <CommentThreadClient
                  nodes={tree}
                  context={threadContext}
                  visualStyle="hn"
                />
              </div>
              <div className="rounded-md border border-white/25 bg-black/25 px-4 py-4 backdrop-blur-[1px]">
                <CommentForm
                  context={threadContext}
                  parentId={parentId}
                  visualStyle="hn"
                />
              </div>
            </div>
          </div>
        </div>
      ) : !ticker ? (
        <p className="panel-dark">
          Search for a market above, then select one to load prices and open the
          comment thread.
        </p>
      ) : null}
    </AppShell>
  );
}
