"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { usePathname } from "next/navigation";
import Script from "next/script";

export const FTDP_SNIPPET_URL = "/sdk/ftdp-snippet-v1.7.0-r3.js";
export const FTDP_SNIPPET_INTEGRITY =
  "sha384-TQpaIegEO05rEwjAVGKagltEUkzUN2rWTXE3Vktopu9egvzS5kF8a7q2uHlJSk1I";
export const FTDP_ENDPOINT = "https://ftdp-node-production.up.railway.app";
export const FTDP_CONSENT_STORAGE_KEY = "cp_ftdp_consent_v1";
export const FTDP_CONSENT_CHANGED_EVENT = "cp:ftdp-consent-changed";
export const FTDP_SENSITIVE_ROUTE_RE = /^\/(profile|humanity|admin)(\/|$)/i;

const DEFAULT_FTDP_DEPLOYMENT_ID =
  "0x5c384abf198ff4c94867dfafe0c12ba37b37a5adf67490994eb50a725d58d1a5";
const DEFAULT_FTDP_CONTRIBUTOR_WALLET =
  "dga7yi2pqYoMghGa21GrikdGiHNXZirx9gKSHfGRFmr";

const DEPLOYMENT_ID_RE = /^0x[0-9a-f]{64}$/i;
const SOLANA_BASE58_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const SRI_HASH_RE = /^sha(?:256|384|512)-[A-Za-z0-9+/=]+$/;

export interface FtdpInitConfig {
  endpoint: string;
  deploymentId: string;
  namespace: string;
  consentFlags: string;
  cookieBridge: boolean;
  payoutRail: string;
  contributorSolanaWallet: string;
  autoCapture: {
    pageViews: boolean;
    clicks: boolean;
    scrollDepth: boolean;
    forms: boolean;
    cookies: boolean;
    ecommerce: boolean;
  };
  compliance: {
    plan: string;
    policyVersion: string;
    jurisdiction: string;
    defaultListSlug: string;
  };
}

export function validateFtdpDeploymentId(raw: string | undefined | null): string {
  const trimmed = raw?.trim() ?? "";
  return DEPLOYMENT_ID_RE.test(trimmed) ? trimmed : DEFAULT_FTDP_DEPLOYMENT_ID;
}

export function validateFtdpContributorWallet(
  raw: string | undefined | null,
): string {
  const first = raw?.trim() ?? "";
  if (SOLANA_BASE58_RE.test(first)) return first;
  return DEFAULT_FTDP_CONTRIBUTOR_WALLET;
}

export function validateFtdpSnippetSri(raw: string | undefined | null): string | undefined {
  const trimmed = raw?.trim() ?? "";
  return SRI_HASH_RE.test(trimmed) ? trimmed : undefined;
}

export function isSensitiveFtdpRoute(pathname: string | null | undefined): boolean {
  return FTDP_SENSITIVE_ROUTE_RE.test((pathname || "/").trim());
}

/**
 * Returns true when browser Global Privacy Control (GPC) or Do Not Track (DNT) is enabled.
 */
export function hasBrowserPrivacySignal(
  nav: { globalPrivacyControl?: unknown; doNotTrack?: unknown } | undefined =
    typeof navigator !== "undefined"
      ? (navigator as Navigator & { globalPrivacyControl?: unknown })
      : undefined,
  win: { doNotTrack?: unknown } | undefined =
    typeof window !== "undefined"
      ? (window as Window & { doNotTrack?: unknown })
      : undefined,
): boolean {
  try {
    if (nav) {
      if (nav.globalPrivacyControl === true) return true;
      if (nav.doNotTrack === "1" || nav.doNotTrack === "yes") return true;
    }
    if (win && win.doNotTrack === "1") return true;
  } catch {
    // Ignore restricted navigator/window getters
  }
  return false;
}

/**
 * Builds the strictly validated FTDP v1.7.0 Free Compliance Suite configuration (H-20).
 * - Never interpolates env vars into inline `<Script>` HTML strings.
 * - Disables `forms`, `cookies`, `ecommerce`, and `cookieBridge` to protect authenticated wallet/account pages.
 */
export function buildValidatedFtdpInitConfig(env?: {
  deploymentId?: string;
  contributorWallet?: string;
}): FtdpInitConfig {
  return {
    endpoint: FTDP_ENDPOINT,
    deploymentId: validateFtdpDeploymentId(
      env?.deploymentId ?? process.env.NEXT_PUBLIC_FTDP_DEPLOYMENT_ID,
    ),
    namespace: "commentprotocol.com",
    consentFlags: "11",
    cookieBridge: false,
    payoutRail: "solana-usdc",
    contributorSolanaWallet: validateFtdpContributorWallet(
      env?.contributorWallet ?? process.env.NEXT_PUBLIC_FTDP_CONTRIBUTOR_WALLET,
    ),
    autoCapture: {
      pageViews: true,
      clicks: true,
      scrollDepth: true,
      forms: false,
      cookies: false,
      ecommerce: false,
    },
    compliance: {
      plan: "free-community",
      policyVersion: "2026-04",
      jurisdiction: "AUTO",
      defaultListSlug: "default-contacts",
    },
  };
}

type FtdpWindow = Window & {
  FTDP?: {
    init?: (config: FtdpInitConfig) => void;
    setConsent?: (flags: string | boolean) => void;
    optOut?: () => void;
  };
};

function readStoredConsent(): boolean {
  if (typeof window === "undefined") return false;
  if (hasBrowserPrivacySignal()) return false;
  try {
    return window.localStorage.getItem(FTDP_CONSENT_STORAGE_KEY) !== "false";
  } catch {
    return true;
  }
}

function revokeFtdpRuntimeConsent(): void {
  if (typeof window === "undefined") return;
  const ftdp = (window as FtdpWindow).FTDP;
  try {
    if (typeof ftdp?.setConsent === "function") {
      ftdp.setConsent("0");
    }
    if (typeof ftdp?.optOut === "function") {
      ftdp.optOut();
    }
  } catch {
    // Best-effort revocation signal
  }
}

/**
 * Client-only FTDP compliance snippet loader mounted inside `src/app/(shell)/layout.tsx`
 * (never on `/embed/*`, `/privacy`, `/terms`, `/download`, `/whitepaper`, `/profile`, `/humanity`, or `/admin`).
 * Self-hosts the pinned `ftdp-snippet-v1.7.0-r3.js` bundle with hardcoded SHA-384 SRI,
 * honors browser GPC/DNT, and propagates cross-tab opt-out via `ftdp.setConsent("0")`.
 */
export function FtdpComplianceScript() {
  const pathname = usePathname();
  const isSensitiveRoute = isSensitiveFtdpRoute(pathname);
  const [consentReady, setConsentReady] = useState(false);
  const [consentGranted, setConsentGranted] = useState(false);
  const initializedRef = useRef(false);

  const config = useMemo(() => buildValidatedFtdpInitConfig(), []);

  const tryInitFtdp = useCallback(() => {
    if (typeof window === "undefined") return;
    if (isSensitiveFtdpRoute(window.location.pathname) || !readStoredConsent()) {
      revokeFtdpRuntimeConsent();
      return;
    }
    const ftdp = (window as FtdpWindow).FTDP;
    if (initializedRef.current) {
      try {
        if (typeof ftdp?.setConsent === "function") {
          ftdp.setConsent(config.consentFlags);
        }
      } catch {
        // Best-effort consent restoration
      }
      return;
    }
    if (ftdp && typeof ftdp.init === "function") {
      initializedRef.current = true;
      ftdp.init(config);
    }
  }, [config]);

  useEffect(() => {
    const initial = !isSensitiveRoute && readStoredConsent();
    setConsentGranted(initial);
    setConsentReady(true);

    const handleConsentEvent = (ev: Event) => {
      const detail = (ev as CustomEvent<{ granted?: unknown }>).detail;
      const rawGranted =
        typeof detail?.granted === "boolean" ? detail.granted : readStoredConsent();
      const nextGranted =
        rawGranted && !hasBrowserPrivacySignal() && !isSensitiveFtdpRoute(window.location.pathname);
      setConsentGranted(nextGranted);
      if (!nextGranted) {
        revokeFtdpRuntimeConsent();
      } else {
        tryInitFtdp();
      }
    };

    const handleStorage = (ev: StorageEvent) => {
      if (ev.key !== null && ev.key !== FTDP_CONSENT_STORAGE_KEY) return;
      const nextGranted =
        ev.newValue !== "false" &&
        !hasBrowserPrivacySignal() &&
        !isSensitiveFtdpRoute(window.location.pathname);
      setConsentGranted(nextGranted);
      if (!nextGranted) {
        revokeFtdpRuntimeConsent();
      } else {
        tryInitFtdp();
      }
    };

    window.addEventListener(FTDP_CONSENT_CHANGED_EVENT, handleConsentEvent);
    window.addEventListener("storage", handleStorage);
    return () => {
      window.removeEventListener(FTDP_CONSENT_CHANGED_EVENT, handleConsentEvent);
      window.removeEventListener("storage", handleStorage);
    };
  }, [isSensitiveRoute, tryInitFtdp]);

  useEffect(() => {
    if (isSensitiveRoute) {
      revokeFtdpRuntimeConsent();
      return;
    }
    if (consentReady && consentGranted) {
      tryInitFtdp();
    } else if (consentReady && !consentGranted) {
      revokeFtdpRuntimeConsent();
    }
  }, [isSensitiveRoute, consentReady, consentGranted, tryInitFtdp]);

  // Suppress FTDP script loading completely on sensitive account/wallet/verification routes
  // and whenever browser privacy signals (GPC/DNT) or explicit opt-out are active.
  if (isSensitiveRoute) {
    return null;
  }

  return (
    <Script
      id="ftdp-compliance-snippet"
      src={FTDP_SNIPPET_URL}
      strategy="afterInteractive"
      integrity={FTDP_SNIPPET_INTEGRITY}
      crossOrigin="anonymous"
      onLoad={tryInitFtdp}
    />
  );
}
