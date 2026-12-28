"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { dollarsToCentsLabel } from "@/lib/kalshi-public";

type MarketHit = {
  ticker: string;
  event_ticker: string;
  title: string;
  yes_sub_title: string;
  no_sub_title: string;
  yes_bid_dollars?: string;
  yes_ask_dollars?: string;
  last_price_dollars?: string;
};

export function MarketsSearch() {
  const router = useRouter();
  const [q, setQ] = useState("");
  const [hits, setHits] = useState<MarketHit[]>([]);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const runSearch = useCallback(async (term: string) => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    setErr(null);
    try {
      const res = await fetch(
        `/api/markets/kalshi/search?q=${encodeURIComponent(term.trim())}&limit=40`,
        { cache: "no-store", signal: controller.signal }
      );
      const j = (await res.json().catch(() => ({}))) as {
        markets?: MarketHit[];
        error?: string;
      };
      if (controller.signal.aborted) return;
      if (!res.ok) {
        setHits([]);
        setErr(j.error ?? "Search failed");
        return;
      }
      setHits(j.markets ?? []);
    } catch (e) {
      if (e instanceof DOMException && e.name === "AbortError") return;
      if (controller.signal.aborted) return;
      setHits([]);
      setErr("Network error");
    } finally {
      if (abortRef.current === controller) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    const t = setTimeout(() => {
      void runSearch(q);
    }, 320);
    return () => clearTimeout(t);
  }, [q, runSearch]);

  function selectMarket(hit: MarketHit) {
    router.push(`/markets?ticker=${encodeURIComponent(hit.ticker)}`);
    setHits([]);
    setQ(hit.title.slice(0, 80));
  }

  return (
    <div className="relative space-y-2">
      <label className="block text-[11px] font-medium uppercase tracking-wide text-zinc-600">
        Search open Kalshi markets (live public data)
      </label>
      <input
        type="search"
        value={q}
        onChange={(e) => setQ(e.target.value)}
        placeholder="e.g. super bowl, fed, bitcoin…"
        className="w-full border border-zinc-400 bg-white px-3 py-2 text-sm text-zinc-900 shadow-inner focus:border-zinc-800 focus:outline-none"
        autoComplete="off"
      />
      {loading ? (
        <p className="text-[12px] text-zinc-500">Loading markets…</p>
      ) : null}
      {err ? <p className="text-[12px] text-red-700">{err}</p> : null}
      {hits.length > 0 ? (
        <ul className="absolute z-10 mt-1 max-h-72 w-full overflow-auto border-2 border-zinc-900 bg-white shadow-[4px_4px_0_0_rgba(0,0,0,0.12)]">
          {hits.map((h) => (
            <li key={h.ticker} className="border-b border-zinc-200 last:border-b-0">
              <button
                type="button"
                onClick={() => selectMarket(h)}
                className="w-full px-3 py-2 text-left text-[12px] hover:bg-zinc-100"
              >
                <div className="font-semibold text-zinc-900">{h.title}</div>
                <div className="mt-0.5 font-mono text-[11px] text-zinc-500">
                  {h.ticker}
                </div>
                <div className="mt-1 text-[11px] text-zinc-600">
                  Yes bid/ask {dollarsToCentsLabel(h.yes_bid_dollars)} /{" "}
                  {dollarsToCentsLabel(h.yes_ask_dollars)} · last {dollarsToCentsLabel(h.last_price_dollars)}
                </div>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
