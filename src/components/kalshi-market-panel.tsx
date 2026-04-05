"use client";

import { useEffect, useState } from "react";

type Detail = {
  ticker: string;
  event_ticker: string;
  title: string;
  yes_sub_title: string;
  no_sub_title: string;
  yes_bid: string;
  yes_ask: string;
  no_bid: string;
  no_ask: string;
  last: string;
  close_time?: string;
  rules_primary: string;
};

export function KalshiMarketPanel({ ticker }: { ticker: string | null }) {
  const [data, setData] = useState<Detail | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!ticker) {
      setData(null);
      setErr(null);
      return;
    }
    let active = true;
    setLoading(true);
    setErr(null);
    void (async () => {
      try {
        const res = await fetch(
          `/api/markets/kalshi/detail?ticker=${encodeURIComponent(ticker)}`,
          { cache: "no-store" }
        );
        const j = (await res.json()) as Detail & { error?: string };
        if (!active) return;
        if (!res.ok) {
          setData(null);
          setErr(j.error ?? "Could not load market");
          return;
        }
        setData(j);
      } catch {
        if (active) {
          setData(null);
          setErr("Network error");
        }
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [ticker]);

  if (!ticker) {
    return (
      <p className="text-sm text-zinc-500">
        Search and select a market to load live yes/no prices from Kalshi.
      </p>
    );
  }

  if (loading) {
    return (
      <div className="h-40 animate-pulse border-2 border-zinc-700 bg-zinc-900/40" />
    );
  }

  if (err || !data) {
    return <p className="text-sm text-red-600">{err ?? "Unknown error"}</p>;
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-2 border-b border-zinc-600 pb-3">
        <div>
          <h3 className="text-sm font-bold text-white">{data.title}</h3>
          <p className="mt-1 font-mono text-[11px] text-zinc-400">{data.ticker}</p>
        </div>
        <a
          href="https://kalshi.com/"
          target="_blank"
          rel="noreferrer"
          className="shrink-0 border border-white/40 bg-white/10 px-2 py-1 text-[10px] font-bold uppercase tracking-wider text-white hover:bg-white/20"
        >
          Kalshi →
        </a>
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <div className="border border-blue-500/50 bg-blue-950/40 p-3">
          <p className="text-[10px] font-bold uppercase tracking-wider text-blue-200">
            Yes · {data.yes_sub_title}
          </p>
          <p className="mt-2 text-2xl font-bold text-white">{data.yes_ask}</p>
          <p className="text-[11px] text-zinc-400">Ask (buy yes) · bid {data.yes_bid}</p>
        </div>
        <div className="border border-violet-500/50 bg-violet-950/40 p-3">
          <p className="text-[10px] font-bold uppercase tracking-wider text-violet-200">
            No · {data.no_sub_title}
          </p>
          <p className="mt-2 text-2xl font-bold text-white">{data.no_ask}</p>
          <p className="text-[11px] text-zinc-400">Ask (buy no) · bid {data.no_bid}</p>
        </div>
      </div>

      <p className="text-[11px] text-zinc-500">
        Last trade yes-side: <span className="text-zinc-300">{data.last}</span>
        {data.close_time ? (
          <>
            {" "}
            · Closes{" "}
            <span className="text-zinc-300">
              {new Date(data.close_time).toLocaleString()}
            </span>
          </>
        ) : null}
      </p>

      {data.rules_primary ? (
        <p className="line-clamp-6 text-[11px] leading-snug text-zinc-400">
          {data.rules_primary}
        </p>
      ) : null}
    </div>
  );
}
