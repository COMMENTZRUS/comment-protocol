"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Script from "next/script";

export const FTDP_SNIPPET_URL = "https://fairtradedata.org/sdk/ftdp-snippet.js";
export const FTDP_ENDPOINT = "https://ftdp-node-production.up.railway.app";
export const FTDP_CONSENT_STORAGE_KEY = "cp_ftdp_consent_v1";
export const FTDP_CONSENT_CHANGED_EVENT = "cp:ftdp-consent-changed";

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
  payoutRail: string;
  contributorSolanaWallet: string;
  autoCapture: {
    pageViews: boolean;
    clicks: boolean;
    scrollDepth: boolean;
    forms: false;
    cookies: false;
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
  fallbackRaw?: string | undefined | null,
): string {
  const first = raw?.trim() ?? "";
  if (SOLANA_BASE58_RE.test(first)) return first;
  const second = fallbackRaw?.trim() ?? "";
  if (SOLANA_BASE58_RE.test(second)) return second;
  return DEFAULT_FTDP_CONTRIBUTOR_WALLET;
}

export function validateFtdpSnippetSri(raw: string | undefined | null): string | undefined {
  const trimmed = raw?.trim() ?? "";
  return SRI_HASH_RE.test(trimmed) ? trimmed : undefined;
}

/**
 * Builds the strictly validated FTDP web compliance configuration (H-14 & M-10).
 * - Never interpolates env vars into inline `<Script>` HTML strings.
 * - Forces `forms: false` and `cookies: false` to protect auth/wallet/profile routes.
 */
export function buildValidatedFtdpInitConfig(env?: {
  deploymentId?: string;
  contributorWallet?: string;
  fallbackFeeAddress?: string;
}): FtdpInitConfig {
  return {
    endpoint: FTDP_ENDPOINT,
    deploymentId: validateFtdpDeploymentId(
      env?.deploymentId ?? process.env.NEXT_PUBLIC_FTDP_DEPLOYMENT_ID,
    ),
    namespace: "commentprotocol.com",
    consentFlags: "11",
    payoutRail: "solana-usdc",
    contributorSolanaWallet: validateFtdpContributorWallet(
      env?.contributorWallet ?? process.env.NEXT_PUBLIC_FTDP_CONTRIBUTOR_WALLET,
      env?.fallbackFeeAddress ?? process.env.NEXT_PUBLIC_SOLANA_FEE_ADDRESS,
    ),
    autoCapture: {
      pageViews: true,
      clicks: true,
      scrollDepth: true,
      forms: false,
      cookies: false,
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
  try {
    return window.localStorage.getItem(FTDP_CONSENT_STORAGE_KEY) !== "false";
  } catch {
    return true;
  }
}

/**
 * Client-only FTDP compliance snippet loader mounted strictly inside `src/app/(shell)/layout.tsx`
 * (never on `/embed/*`, `/privacy`, `/terms`, `/download`, or `/whitepaper`).
 * Respects `cp_ftdp_consent_v1` in localStorage and live `cp:ftdp-consent-changed` events.
 */
export function FtdpComplianceScript() {
  const [consentReady, setConsentReady] = useState(false);
  const [consentGranted, setConsentGranted] = useState(false);
  const initializedRef = useRef(false);

  const config = useMemo(() => buildValidatedFtdpInitConfig(), []);
  const sriIntegrity = useMemo(
    () => validateFtdpSnippetSri(process.env.NEXT_PUBLIC_FTDP_SNIPPET_SRI),
    [],
  );

  const tryInitFtdp = useCallback(() => {
    if (typeof window === "undefined" || initializedRef.current) return;
    if (!readStoredConsent()) return;
    const ftdp = (window as FtdpWindow).FTDP;
    if (ftdp && typeof ftdp.init === "function") {
      initializedRef.current = true;
      ftdp.init(config);
    }
  }, [config]);

  useEffect(() => {
    const initial = readStoredConsent();
    setConsentGranted(initial);
    setConsentReady(true);

    const handleConsentEvent = (ev: Event) => {
      const detail = (ev as CustomEvent<{ granted?: unknown }>).detail;
      const nextGranted =
        typeof detail?.granted === "boolean" ? detail.granted : readStoredConsent();
      setConsentGranted(nextGranted);
      if (!nextGranted) {
        const ftdp = (window as FtdpWindow).FTDP;
        try {
          if (typeof ftdp?.optOut === "function") {
            ftdp.optOut();
          } else if (typeof ftdp?.setConsent === "function") {
            ftdp.setConsent("00");
          }
        } catch {
          // Best-effort revocation signal
        }
      } else {
        tryInitFtdp();
      }
    };

    const handleStorage = (ev: StorageEvent) => {
      if (ev.key !== FTDP_CONSENT_STORAGE_KEY) return;
      const nextGranted = ev.newValue !== "false";
      setConsentGranted(nextGranted);
      if (nextGranted) {
        tryInitFtdp();
      }
    };

    window.addEventListener(FTDP_CONSENT_CHANGED_EVENT, handleConsentEvent);
    window.addEventListener("storage", handleStorage);
    return () => {
      window.removeEventListener(FTDP_CONSENT_CHANGED_EVENT, handleConsentEvent);
      window.removeEventListener("storage", handleStorage);
    };
  }, [tryInitFtdp]);

  useEffect(() => {
    if (consentReady && consentGranted) {
      tryInitFtdp();
    }
  }, [consentReady, consentGranted, tryInitFtdp]);

  if (!consentReady || !consentGranted) {
    return null;
  }

  return (
    <Script
      id="ftdp-compliance-snippet"
      src={FTDP_SNIPPET_URL}
      strategy="afterInteractive"
      {...(sriIntegrity
        ? { integrity: sriIntegrity, crossOrigin: "anonymous" as const }
        : {})}
      onLoad={tryInitFtdp}
    />
  );
}
