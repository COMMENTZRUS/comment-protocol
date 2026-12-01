"use client";

import { useState } from "react";

/**
 * Displays a NASA SkyView DSS2 cutout (served via our /api/stars/cutout proxy
 * with a clean image/jpeg Content-Type so browsers never block it via ORB/CORB).
 */
export function StarsSkyViewCutout({
  skyUrl,
  directUrl,
  objectLabel,
}: {
  skyUrl: string;
  directUrl?: string;
  objectLabel: string;
}) {
  const [outcome, setOutcome] = useState<{
    url: string;
    state: "loaded" | "failed";
  } | null>(null);

  const status =
    outcome && outcome.url === skyUrl ? outcome.state : "loading";

  const fallbackHref = directUrl || skyUrl;

  if (status === "failed") {
    return (
      <div className="flex aspect-square w-full max-w-xl flex-col items-center justify-center gap-3 border-2 border-dashed border-zinc-600 bg-zinc-900/80 p-6 text-center">
        <p className="text-sm text-zinc-400">
          DSS2 sky preview did not load (upstream timeout or network). Open the
          cutout directly from CDS Aladin.
        </p>
        <a
          href={fallbackHref}
          target="_blank"
          rel="noreferrer"
          className="text-sm font-semibold text-lime-400 underline"
        >
          Open sky cutout image →
        </a>
      </div>
    );
  }

  return (
    <div className="relative aspect-square w-full max-w-xl overflow-hidden border-2 border-zinc-700 bg-black shadow-[4px_4px_0_0_rgba(255,255,255,0.12)]">
      {status === "loading" ? (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-zinc-950/80 text-xs text-zinc-400">
          Loading DSS2 cutout…
        </div>
      ) : null}
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        key={skyUrl}
        src={skyUrl}
        alt={`DSS2 image of ${objectLabel}`}
        className="h-full w-full object-cover"
        loading="eager"
        decoding="async"
        onLoad={() => setOutcome({ url: skyUrl, state: "loaded" })}
        onError={() => setOutcome({ url: skyUrl, state: "failed" })}
      />
      <div className="pointer-events-none absolute left-2 top-2 border border-white/80 bg-black/70 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider text-white">
        SIMBAD
      </div>
      <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
        <span className="text-2xl leading-none text-lime-400 drop-shadow-[0_0_2px_rgba(0,0,0,0.9)]">
          +
        </span>
      </div>
    </div>
  );
}
