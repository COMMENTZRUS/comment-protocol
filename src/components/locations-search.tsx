"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";

type Hit = {
  lat: number;
  lng: number;
  label: string;
  placeKey: string;
};

export function LocationsSearch() {
  const router = useRouter();
  const [q, setQ] = useState("");
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [hits, setHits] = useState<Hit[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const abortRef = useRef<AbortController | null>(null);

  const runSearch = useCallback(async (query: string) => {
    const t = query.trim();
    abortRef.current?.abort();
    if (!t) {
      abortRef.current = null;
      setHits([]);
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    setErr(null);
    try {
      const res = await fetch(`/api/geocode?q=${encodeURIComponent(t)}`, {
        signal: controller.signal,
      });
      const j = (await res.json().catch(() => ({}))) as {
        results?: Hit[];
        error?: string;
      };
      if (controller.signal.aborted) return;
      if (!res.ok) {
        setErr(j.error ?? "Search failed");
        setHits([]);
        return;
      }
      setHits(j.results ?? []);
    } catch (e) {
      if (e instanceof DOMException && e.name === "AbortError") return;
      if (controller.signal.aborted) return;
      setErr("Network error");
      setHits([]);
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
    const t = q.trim();
    if (!t) {
      setHits([]);
      return;
    }
    const id = window.setTimeout(() => void runSearch(t), 350);
    return () => window.clearTimeout(id);
  }, [q, runSearch]);

  useEffect(() => {
    function onDoc(e: MouseEvent) {
      if (!wrapRef.current?.contains(e.target as Node)) setOpen(false);
    }
    document.addEventListener("click", onDoc);
    return () => document.removeEventListener("click", onDoc);
  }, []);

  function go(hit: Hit) {
    const label = hit.label.slice(0, 180);
    const sp = new URLSearchParams({
      lat: String(hit.lat),
      lng: String(hit.lng),
      label,
    });
    router.push(`/locations?${sp.toString()}`);
    setOpen(false);
    setQ("");
    setHits([]);
  }

  return (
    <div ref={wrapRef} className="relative">
      <label className="block text-xs font-bold uppercase tracking-wide text-zinc-700">
        Search address or coordinates
      </label>
      <p className="mt-0.5 text-[11px] text-zinc-600">
        Try a street address, place name, or paste <span className="font-mono">lat, lng</span>{" "}
        (e.g. <span className="font-mono">19.4326, -99.1332</span>).
      </p>
      <div className="mt-2 flex gap-2">
        <input
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            setOpen(true);
          }}
          onFocus={() => setOpen(true)}
          placeholder="Search map…"
          className="min-w-0 flex-1 rounded border border-zinc-400 bg-white px-3 py-2 text-sm text-zinc-900 placeholder:text-zinc-400 focus:border-violet-500 focus:outline-none"
        />
        <button
          type="button"
          onClick={() => void runSearch(q)}
          className="shrink-0 rounded-md bg-violet-600 px-4 py-2 text-sm font-medium text-white hover:bg-violet-500"
        >
          {loading ? "…" : "Search"}
        </button>
      </div>
      {err ? <p className="mt-2 text-sm text-red-600">{err}</p> : null}
      {open && hits.length > 0 ? (
        <ul className="absolute z-20 mt-1 max-h-64 w-full overflow-auto rounded border border-zinc-300 bg-white py-1 text-left text-sm shadow-lg">
          {hits.map((h) => (
            <li key={h.placeKey}>
              <button
                type="button"
                onClick={() => go(h)}
                className="w-full px-3 py-2 text-left hover:bg-violet-50"
              >
                <span className="line-clamp-2 text-zinc-900">{h.label}</span>
                <span className="mt-0.5 block font-mono text-[11px] text-zinc-500">
                  {h.lat}, {h.lng}
                </span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
