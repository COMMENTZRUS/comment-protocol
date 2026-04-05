"use client";

import { useState } from "react";

/**
 * NASA SkyView sometimes mislabels JPEG as text/html; browsers usually still
 * decode. referrerPolicy avoids referer-based blocks from some networks.
 */
export function StarsSkyViewCutout({
  skyUrl,
  objectLabel,
}: {
  skyUrl: string;
  objectLabel: string;
}) {
  const [failed, setFailed] = useState(false);

  if (failed) {
    return (
      <div className="flex aspect-square w-full max-w-xl flex-col items-center justify-center gap-3 border-2 border-dashed border-zinc-600 bg-zinc-900/80 p-6 text-center">
        <p className="text-sm text-zinc-400">
          DSS2 preview did not load (SkyView timeout, block, or network). Open the
          cutout directly from NASA.
        </p>
        <a
          href={skyUrl}
          target="_blank"
          rel="noreferrer"
          className="text-sm font-semibold text-lime-400 underline"
        >
          Open SkyView image →
        </a>
      </div>
    );
  }

  return (
    <div className="relative aspect-square w-full max-w-xl overflow-hidden border-2 border-zinc-700 bg-black shadow-[4px_4px_0_0_rgba(255,255,255,0.12)]">
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={skyUrl}
        alt={`DSS2 image of ${objectLabel}`}
        className="h-full w-full object-cover"
        referrerPolicy="no-referrer"
        loading="eager"
        decoding="async"
        onError={() => setFailed(true)}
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
