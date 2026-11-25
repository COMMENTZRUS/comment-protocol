"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";

type Hit = {
  simbadOid: string;
  mainId: string;
  displayName?: string;
  raDeg: number;
  decDeg: number;
  otype: string;
  skyViewUrl: string;
};

const QUICK_PICKS = [
  "Betelgeuse",
  "Vega",
  "Sirius",
  "Polaris",
  "Orion",
  "Proxima Centauri",
];

export function StarsSearch() {
  const router = useRouter();
  const [q, setQ] = useState("");
  const [hits, setHits] = useState<Hit[]>([]);
  const [loading, setLoading] = useState(false);
  const [searchedTerm, setSearchedTerm] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const suppressNextSearchRef = useRef(false);
  const reqIdRef = useRef(0);

  const runSearch = useCallback(async (term: string) => {
    const t = term.trim();
    if (t.length < 2) {
      setHits([]);
      setErr(null);
      setSearchedTerm("");
      setLoading(false);
      return;
    }
    const id = ++reqIdRef.current;
    setLoading(true);
    setErr(null);
    try {
      const res = await fetch(
        `/api/stars/search?q=${encodeURIComponent(t)}`,
        { cache: "no-store" }
      );
      const j = (await res.json()) as { results?: Hit[]; error?: string };
      if (id !== reqIdRef.current) return;
      if (!res.ok) {
        setHits([]);
        setErr(j.error ?? "Search failed");
        setSearchedTerm(t);
        return;
      }
      setHits(j.results ?? []);
      setSearchedTerm(t);
    } catch {
      if (id !== reqIdRef.current) return;
      setHits([]);
      setErr("Network error");
      setSearchedTerm(t);
    } finally {
      if (id === reqIdRef.current) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    if (suppressNextSearchRef.current) {
      suppressNextSearchRef.current = false;
      return;
    }
    const t = setTimeout(() => {
      void runSearch(q);
    }, 320);
    return () => clearTimeout(t);
  }, [q, runSearch]);

  function selectStar(hit: Hit) {
    suppressNextSearchRef.current = true;
    reqIdRef.current += 1;
    setLoading(false);
    setHits([]);
    setErr(null);
    setSearchedTerm("");
    setQ(hit.displayName || hit.mainId);
    router.push(`/stars?oid=${encodeURIComponent(hit.simbadOid)}`);
  }

  return (
    <div className="relative space-y-2">
      <label className="block text-[11px] font-medium uppercase tracking-wide text-zinc-600">
        Search stars or constellations
      </label>
      <input
        type="search"
        value={q}
        onChange={(e) => setQ(e.target.value)}
        placeholder="e.g. Betelgeuse, Vega, Sirius, Orion…"
        className="w-full border border-zinc-400 bg-white px-3 py-2 text-sm text-zinc-900 shadow-inner focus:border-zinc-800 focus:outline-none"
        autoComplete="off"
      />
      <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-zinc-600">
        <span>Try:</span>
        {QUICK_PICKS.map((name) => (
          <button
            key={name}
            type="button"
            onClick={() => setQ(name)}
            className="border border-zinc-300 bg-zinc-50 px-2 py-0.5 text-zinc-800 hover:border-zinc-700 hover:bg-amber-50"
          >
            {name}
          </button>
        ))}
      </div>
      {loading ? (
        <p className="text-[12px] text-zinc-500">Searching SIMBAD…</p>
      ) : null}
      {err ? <p className="text-[12px] text-red-700">{err}</p> : null}
      {!loading && !err && searchedTerm.length >= 2 && hits.length === 0 ? (
        <p className="text-[12px] text-zinc-500">
          No matching stars or constellations found for &ldquo;{searchedTerm}&rdquo;.
        </p>
      ) : null}
      {hits.length > 0 ? (
        <ul className="absolute z-20 mt-1 max-h-72 w-full overflow-auto border border-zinc-400 bg-white shadow-lg">
          {hits.map((h) => {
            const label = h.displayName || h.mainId;
            const showCatalogId = label !== h.mainId;
            return (
              <li key={h.simbadOid}>
                <button
                  type="button"
                  onClick={() => selectStar(h)}
                  className="flex w-full flex-col items-start gap-0.5 border-b border-zinc-200 px-3 py-2 text-left text-sm text-zinc-900 hover:bg-amber-50"
                >
                  <span className="font-medium">
                    {label}
                    {showCatalogId ? (
                      <span className="ml-1.5 text-xs font-normal text-zinc-500">
                        ({h.mainId})
                      </span>
                    ) : null}
                  </span>
                  <span className="text-[11px] text-zinc-500">
                    {h.otype === "Constellation" ? "constellation" : "oid"}{" "}
                    {h.simbadOid}
                    {h.otype ? ` · ${h.otype}` : ""} · α={h.raDeg.toFixed(5)}° δ=
                    {h.decDeg.toFixed(5)}°
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}
