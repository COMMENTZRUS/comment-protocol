"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";

type Hit = {
  simbadOid: string;
  mainId: string;
  raDeg: number;
  decDeg: number;
  otype: string;
  skyViewUrl: string;
};

export function StarsSearch() {
  const router = useRouter();
  const [q, setQ] = useState("");
  const [hits, setHits] = useState<Hit[]>([]);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const runSearch = useCallback(async (term: string, signal: AbortSignal) => {
    const t = term.trim();
    if (t.length < 2) {
      setHits([]);
      setErr(t.length === 1 ? "Type at least 2 characters to search SIMBAD." : null);
      return;
    }
    setLoading(true);
    setErr(null);
    try {
      const res = await fetch(
        `/api/stars/search?q=${encodeURIComponent(t)}`,
        { cache: "no-store", signal }
      );
      const j = (await res.json()) as { results?: Hit[]; error?: string };
      if (!res.ok) {
        setHits([]);
        setErr(j.error ?? "Search failed");
        return;
      }
      setHits(j.results ?? []);
    } catch (e) {
      if (e instanceof DOMException && e.name === "AbortError") {
        return;
      }
      setHits([]);
      setErr("Network error");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const ctrl = new AbortController();
    const t = setTimeout(() => {
      void runSearch(q, ctrl.signal);
    }, 320);
    return () => {
      ctrl.abort();
      clearTimeout(t);
    };
  }, [q, runSearch]);

  function selectStar(hit: Hit) {
    router.push(`/stars?oid=${encodeURIComponent(hit.simbadOid)}`);
    setHits([]);
    setQ(hit.mainId);
  }

  return (
    <div className="relative space-y-2">
      <label className="block text-[11px] font-medium uppercase tracking-wide text-zinc-600">
        Search SIMBAD (name or id substring)
      </label>
      <input
        type="search"
        value={q}
        onChange={(e) => setQ(e.target.value)}
        placeholder="e.g. Betelgeuse, M 31, Vega…"
        className="w-full border border-zinc-400 bg-white px-3 py-2 text-sm text-zinc-900 shadow-inner focus:border-zinc-800 focus:outline-none"
        autoComplete="off"
      />
      {loading ? (
        <p className="text-[12px] text-zinc-500">Searching…</p>
      ) : null}
      {err ? <p className="text-[12px] text-red-700">{err}</p> : null}
      {hits.length > 0 ? (
        <ul className="absolute z-20 mt-1 max-h-72 w-full overflow-auto border border-zinc-400 bg-white shadow-lg">
          {hits.map((h) => (
            <li key={h.simbadOid}>
              <button
                type="button"
                onClick={() => selectStar(h)}
                className="flex w-full flex-col items-start gap-0.5 border-b border-zinc-200 px-3 py-2 text-left text-sm text-zinc-900 hover:bg-amber-50"
              >
                <span className="font-medium">{h.mainId}</span>
                <span className="text-[11px] text-zinc-500">
                  oid {h.simbadOid}
                  {h.otype ? ` · ${h.otype}` : ""} · α={h.raDeg.toFixed(5)}° δ=
                  {h.decDeg.toFixed(5)}°
                </span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
