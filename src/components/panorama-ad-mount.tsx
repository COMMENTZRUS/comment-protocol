"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";

const STORAGE_KEY = "panorama_ad_measurement_v1";

function readMeasurementPref(defaultAllowed: boolean): boolean {
  try {
    const v = localStorage.getItem(STORAGE_KEY);
    if (v === "0") return false;
    if (v === "1") return true;
  } catch {
    /* ignore private mode */
  }
  return defaultAllowed;
}

declare global {
  interface Window {
    __PANORAMA_AD__?: {
      apiUrl: string;
      placementId: string;
      publisherId: string;
      assetOrigin?: string;
      correlationId?: string;
      mountId: string;
      consentGranted?: boolean;
    };
  }
}

export type PanoramaAdMountProps = {
  placementId: string;
  publisherId: string;
  /**
   * When false, never loads the ad script (overrides saved preference).
   * Default true.
   */
  consentGranted?: boolean;
  /** When true (default), read/write `localStorage` for measurement opt-in. */
  persistMeasurementChoice?: boolean;
  className?: string;
  showConfigMessage?: boolean;
};

type PanoramaAdFilmStripProps = {
  placementId: string;
  publisherId: string;
  className?: string;
};

/** Loads Panorama hosted display slot; posts viewability-gated impressions to market-api. */
export function PanoramaAdMount({
  placementId,
  publisherId,
  consentGranted = true,
  persistMeasurementChoice = true,
  className,
  showConfigMessage = true,
}: PanoramaAdMountProps) {
  const mountId = useId().replace(/:/g, "");
  const scriptAnchorRef = useRef<HTMLDivElement>(null);
  const [measurementAllowed, setMeasurementAllowed] = useState(() =>
    persistMeasurementChoice ? readMeasurementPref(true) : true,
  );

  const setPersisted = useCallback((allowed: boolean) => {
    setMeasurementAllowed(allowed);
    try {
      localStorage.setItem(STORAGE_KEY, allowed ? "1" : "0");
    } catch {
      /* ignore */
    }
  }, []);

  const effectiveConsent = consentGranted === false ? false : measurementAllowed;

  useEffect(() => {
    if (!effectiveConsent) {
      delete window.__PANORAMA_AD__;
      return;
    }

    const apiUrl = (process.env.NEXT_PUBLIC_PANORAMA_MARKET_API || "").trim();
    if (!apiUrl) return;

    const rawLoaderOrigin = (
      process.env.NEXT_PUBLIC_PANORAMA_LOADER_ORIGIN || "https://panoramaprotocol.com"
    ).trim();
    let loaderOrigin: string;
    try {
      const parsed = new URL(rawLoaderOrigin);
      if (parsed.protocol !== "https:") return;
      loaderOrigin = parsed.origin;
    } catch {
      return;
    }

    window.__PANORAMA_AD__ = {
      apiUrl,
      placementId,
      publisherId,
      assetOrigin: (
        process.env.NEXT_PUBLIC_PANORAMA_ASSET_ORIGIN || "https://panoramaprotocol.com"
      ).replace(/\/$/, ""),
      correlationId:
        typeof crypto !== "undefined" && crypto.randomUUID
          ? crypto.randomUUID()
          : `corr_${Date.now()}`,
      mountId,
      consentGranted: effectiveConsent,
    };

    const s = document.createElement("script");
    s.src = `${loaderOrigin}/embed/panorama-display-loader.js`;
    s.async = true;
    scriptAnchorRef.current?.appendChild(s);

    return () => {
      delete window.__PANORAMA_AD__;
      s.remove();
    };
  }, [placementId, publisherId, effectiveConsent, mountId]);

  const apiConfigured = Boolean((process.env.NEXT_PUBLIC_PANORAMA_MARKET_API || "").trim());

  return (
    <div className={className}>
      {apiConfigured && persistMeasurementChoice && consentGranted !== false ? (
        <label className="mb-3 flex cursor-pointer items-start gap-2 text-left text-xs text-zinc-600">
          <input
            type="checkbox"
            className="mt-0.5 h-4 w-4 rounded border-zinc-400"
            checked={measurementAllowed}
            onChange={(e) => setPersisted(e.target.checked)}
          />
          <span>
            Allow Panorama viewability measurement (signed impressions to Panorama market-api only;
            no personal data in the payload).
          </span>
        </label>
      ) : null}
      {!apiConfigured && showConfigMessage && process.env.NODE_ENV !== "production" ? (
        <p className="text-xs text-zinc-500">
          Panorama ads are disabled until <code className="font-mono">NEXT_PUBLIC_PANORAMA_MARKET_API</code> is set.
        </p>
      ) : null}
      <div id={mountId} data-panorama-root="" />
      <div ref={scriptAnchorRef} className="hidden" aria-hidden />
    </div>
  );
}

export function PanoramaAdFilmStrip({
  placementId,
  publisherId,
  className,
}: PanoramaAdFilmStripProps) {
  const [measurementAllowed, setMeasurementAllowed] = useState(() => readMeasurementPref(true));

  const setPersisted = useCallback((allowed: boolean) => {
    setMeasurementAllowed(allowed);
    try {
      localStorage.setItem(STORAGE_KEY, allowed ? "1" : "0");
    } catch {
      /* ignore */
    }
  }, []);

  const apiConfigured = Boolean((process.env.NEXT_PUBLIC_PANORAMA_MARKET_API || "").trim());

  return (
    <div className={className}>
      {apiConfigured ? (
        <label className="mb-3 flex cursor-pointer items-start gap-2 text-left text-xs text-zinc-600">
          <input
            type="checkbox"
            className="mt-0.5 h-4 w-4 rounded border-zinc-400"
            checked={measurementAllowed}
            onChange={(e) => setPersisted(e.target.checked)}
          />
          <span>
            Allow Panorama viewability measurement (signed impressions to Panorama market-api only;
            no personal data in the payload).
          </span>
        </label>
      ) : process.env.NODE_ENV !== "production" ? (
        <p className="mb-3 text-xs text-zinc-500">
          Panorama ads are disabled until <code className="font-mono">NEXT_PUBLIC_PANORAMA_MARKET_API</code> is set.
        </p>
      ) : null}

      <div
        className="panorama-filmstrip overflow-x-auto border-y-[7px] border-[#1b1447] px-[10px] py-[6px]"
        style={{
          background:
            "radial-gradient(circle at 5px 5px, rgba(0,0,0,0.8) 3px, transparent 3.8px) 0 0 / 24px 24px repeat-x, radial-gradient(circle at 5px calc(100% - 5px), rgba(0,0,0,0.8) 3px, transparent 3.8px) 0 100% / 24px 24px repeat-x, linear-gradient(180deg, rgba(18, 11, 52, 0.98), rgba(7, 5, 26, 0.98))",
        }}
      >
        {/* TODO(panorama-dynamic-ads): Replace static LUMEN & CIRCLE topnews.network
            fallback cards with dynamic Panorama ad delivery slots so L1 stays app-neutral. */}
        <div className="grid min-w-[1140px] grid-cols-[minmax(330px,1fr)_minmax(450px,1.15fr)_minmax(330px,1fr)] items-stretch gap-[9px]">
          <a
            href="https://topnews.network/crypto"
            target="_blank"
            rel="noreferrer noopener sponsored"
            className="flex h-[170px] flex-col justify-between rounded-[8px] border border-[rgba(117,102,168,0.58)] bg-[linear-gradient(145deg,rgba(5,11,39,0.98),rgba(9,7,27,0.98))] px-[10px] pb-[8px] pt-[10px] text-[#eef2ff] no-underline"
          >
            <div className="flex items-center justify-between gap-2">
              <strong className="text-xs tracking-[0.08em]">LUMEN</strong>
              <span className="rounded-full border border-[rgba(191,201,255,0.35)] px-1.5 py-[1px] text-[10px] text-[#d6dcff]">
                Ad
              </span>
            </div>
            <p className="my-2 text-[19px] font-bold leading-[1.1]">High-throughput RPC for builders</p>
            <span className="inline-flex w-fit rounded-md bg-[linear-gradient(90deg,#6d5bff,#7f3cff)] px-[9px] py-[5px] text-[11px] font-bold text-white">
              Get started
            </span>
          </a>

          <div className="panorama-filmstrip__center h-[170px] overflow-hidden rounded-[8px] border border-[rgba(117,102,168,0.58)] bg-[rgba(14,8,44,0.92)]">
            <PanoramaAdMount
              placementId={placementId}
              publisherId={publisherId}
              consentGranted={measurementAllowed}
              persistMeasurementChoice={false}
              showConfigMessage={false}
              className="h-full [&_[data-panorama-root]]:h-full [&_[data-panorama-root]]:w-full"
            />
          </div>

          <a
            href="https://topnews.network/crypto"
            target="_blank"
            rel="noreferrer noopener sponsored"
            className="flex h-[170px] flex-col justify-between rounded-[8px] border border-[rgba(117,102,168,0.58)] bg-[linear-gradient(145deg,rgba(5,11,39,0.98),rgba(9,7,27,0.98))] px-[10px] pb-[8px] pt-[10px] text-[#eef2ff] no-underline"
          >
            <div className="flex items-center justify-between gap-2">
              <strong className="text-xs tracking-[0.08em]">CIRCLE</strong>
              <span className="rounded-full border border-[rgba(191,201,255,0.35)] px-1.5 py-[1px] text-[10px] text-[#d6dcff]">
                Ad
              </span>
            </div>
            <p className="my-2 text-[19px] font-bold leading-[1.1]">Payments built for the internet</p>
            <span className="inline-flex w-fit rounded-md bg-[linear-gradient(90deg,#1d84ff,#00a9ff)] px-[9px] py-[5px] text-[11px] font-bold text-white">
              Build now
            </span>
          </a>
        </div>
      </div>
      <style>{`
        .panorama-filmstrip .panorama-ad-slot { max-width: none !important; margin: 0 !important; }
        .panorama-filmstrip .panorama-ad-inner {
          border-radius: 8px !important;
          height: 170px !important;
          min-height: 170px !important;
          display: flex !important;
          flex-direction: column !important;
          border: 0 !important;
          background: rgba(7, 10, 33, 0.98) !important;
        }
        .panorama-filmstrip .panorama-ad-body {
          padding: 20px 8px 6px !important;
          min-height: 0 !important;
          flex: 1 !important;
          display: flex !important;
          align-items: stretch !important;
        }
        .panorama-filmstrip .panorama-ad-body > a,
        .panorama-filmstrip .panorama-ad-body > span {
          width: 100% !important;
          display: block !important;
        }
        .panorama-filmstrip .panorama-ad-body img {
          width: 100% !important;
          height: 100% !important;
          max-width: 100% !important;
          object-fit: cover !important;
          border-radius: 7px !important;
        }
        .panorama-filmstrip .panorama-ad-foot {
          padding: 4px 8px !important;
          font-size: 10px !important;
          min-height: 24px !important;
        }
      `}</style>
    </div>
  );
}
