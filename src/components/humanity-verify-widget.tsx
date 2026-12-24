"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAppAuth } from "@/components/app-auth-context";

export const HUMANITY_STATUS_UPDATED_EVENT = "cp:humanity-status-updated";
export const GITCOIN_PASSPORT_APP_URL = "https://app.passport.xyz";
export const MOBILE_VERIFY_URL =
  "https://www.commentprotocol.com/humanity?verifyHuman=1";

// Precomputed QR code (ECC Level M, margin 1, 35x35) for https://www.commentprotocol.com/humanity?verifyHuman=1
const MOBILE_VERIFY_QR_PATH =
  "M1 1.5h7m2 0h1m1 0h3m2 0h5m2 0h1m2 0h7M1 2.5h1m5 0h1m3 0h1m2 0h4m4 0h1m4 0h1m5 0h1M1 3.5h1m1 0h3m1 0h1m1 0h3m1 0h2m5 0h1m1 0h4m1 0h1m1 0h3m1 0h1M1 4.5h1m1 0h3m1 0h1m1 0h1m1 0h1m3 0h5m1 0h1m1 0h1m1 0h1m1 0h1m1 0h3m1 0h1M1 5.5h1m1 0h3m1 0h1m1 0h1m2 0h3m1 0h1m1 0h1m1 0h1m3 0h1m2 0h1m1 0h3m1 0h1M1 6.5h1m5 0h1m1 0h10m4 0h1m1 0h1m1 0h1m5 0h1M1 7.5h7m1 0h1m1 0h1m1 0h1m1 0h1m1 0h1m1 0h1m1 0h1m1 0h1m1 0h1m1 0h7M9 8.5h3m1 0h1m1 0h2m3 0h6M1 9.5h1m1 0h5m6 0h3m1 0h1m1 0h2m1 0h1m1 0h1m1 0h5M3 10.5h4m1 0h5m4 0h1m2 0h3m1 0h1m2 0h2m1 0h4M2 11.5h1m1 0h4m1 0h1m2 0h1m3 0h1m2 0h1m3 0h1m1 0h2m2 0h1m1 0h2M1 12.5h4m5 0h3m2 0h1m1 0h1m4 0h1m1 0h1m4 0h3M1 13.5h4m2 0h2m4 0h1m5 0h1m3 0h2m1 0h1m2 0h2m2 0h1M3 14.5h2m1 0h1m3 0h2m2 0h4m1 0h3m1 0h2m1 0h2m2 0h4M2 15.5h1m1 0h2m1 0h1m1 0h1m2 0h1m1 0h2m5 0h3m2 0h2m2 0h3M5 16.5h1m2 0h3m6 0h1m1 0h1m2 0h2m2 0h6M1 17.5h2m1 0h2m1 0h3m3 0h1m1 0h1m2 0h1m2 0h1m1 0h1m1 0h2m1 0h2m3 0h1M1 18.5h2m2 0h2m2 0h1m1 0h1m1 0h2m3 0h4m2 0h5m1 0h2m1 0h1M2 19.5h3m2 0h2m1 0h1m1 0h5m1 0h1m3 0h1m4 0h3m1 0h2M1 20.5h3m1 0h2m1 0h1m3 0h1m1 0h6m1 0h4m1 0h1m1 0h6M2 21.5h4m1 0h1m1 0h1m1 0h1m1 0h3m1 0h1m4 0h2m1 0h1m2 0h3m1 0h2M1 22.5h2m1 0h1m4 0h1m3 0h4m1 0h4m2 0h1m1 0h2m2 0h1m2 0h1M1 23.5h1m1 0h1m3 0h2m1 0h2m2 0h5m2 0h3m1 0h2m1 0h5M1 24.5h1m2 0h1m1 0h1m1 0h3m2 0h2m1 0h1m4 0h4m1 0h2m1 0h3m1 0h1M1 25.5h1m1 0h1m2 0h4m1 0h4m1 0h1m1 0h1m1 0h2m1 0h1m1 0h5m2 0h1M9 26.5h1m1 0h1m2 0h2m1 0h1m1 0h3m2 0h2m3 0h1m1 0h1m1 0h1M1 27.5h7m5 0h5m1 0h1m2 0h1m1 0h2m1 0h1m1 0h1m1 0h1M1 28.5h1m5 0h1m1 0h4m1 0h1m2 0h1m2 0h3m1 0h2m3 0h4M1 29.5h1m1 0h3m1 0h1m1 0h2m2 0h1m5 0h2m2 0h1m1 0h6m1 0h2M1 30.5h1m1 0h3m1 0h1m1 0h2m2 0h2m1 0h2m2 0h5m1 0h1m2 0h1m1 0h3M1 31.5h1m1 0h3m1 0h1m1 0h3m2 0h2m2 0h2m1 0h8m1 0h2M1 32.5h1m5 0h1m2 0h1m1 0h3m2 0h1m3 0h4m1 0h2m1 0h3M1 33.5h7m1 0h2m1 0h4m2 0h1m4 0h6m3 0h1";

export type HumanityStatusPayload = {
  threshold: number;
  commentCount: number;
  remainingFreeComments: number;
  required: boolean;
  /** Optional alias supported defensively across backends */
  requiresVerification?: boolean;
  verified: boolean;
  eligibleForPrizePools: boolean;
  provider: "humanity" | "gitcoin" | "both" | null;
  humanityVerified: boolean;
  humanityVerifiedAt: string | null;
  humanityExpiresAt: string | null;
  humanityConfigured: boolean;
  gitcoinVerified: boolean;
  gitcoinScore: number | null;
  gitcoinVerifiedAt: string | null;
  gitcoinExpiresAt: string | null;
  gitcoinConfigured: boolean;
  gitcoinThreshold: number;
};

function isSafeHttpsUrl(raw?: string | null): raw is string {
  if (!raw) return false;
  try {
    const u = new URL(raw);
    return u.protocol === "https:";
  } catch {
    return false;
  }
}

export function HumanityVerifyWidget({
  returnTo,
  id = "humanity-verification",
  onStatusChange,
}: {
  returnTo?: string;
  id?: string;
  onStatusChange?: (status: HumanityStatusPayload) => void;
}) {
  const {
    ready,
    authenticated,
    privyClientConfigured,
    login,
    linkWallet,
    getAccessToken,
    connectedWallets,
    ethWalletAddress,
  } = useAppAuth();

  const [status, setStatus] = useState<HumanityStatusPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [starting, setStarting] = useState(false);
  const [verifyingGitcoin, setVerifyingGitcoin] = useState(false);
  const [showMobileQr, setShowMobileQr] = useState(false);
  const [awaitingVerifyReturn, setAwaitingVerifyReturn] = useState(false);
  const [highlightCard, setHighlightCard] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [gitcoinErrorCode, setGitcoinErrorCode] = useState<string | null>(null);
  const [wantsVerifyHuman, setWantsVerifyHuman] = useState(false);

  const cardRef = useRef<HTMLDivElement | null>(null);
  const verifyBtnRef = useRef<HTMLButtonElement | null>(null);
  const handledAutoStartRef = useRef(false);
  const lastPollAtRef = useRef(0);
  const copiedTimerRef = useRef<number | null>(null);
  const onStatusChangeRef = useRef(onStatusChange);

  useEffect(() => {
    onStatusChangeRef.current = onStatusChange;
  }, [onStatusChange]);

  const hasEvmWallet = useMemo(() => {
    if (ethWalletAddress && /^0x[0-9a-fA-F]{40}$/.test(ethWalletAddress.trim())) {
      return true;
    }
    return connectedWallets.some(
      (w) =>
        w.chainType === "ethereum" &&
        /^0x[0-9a-fA-F]{40}$/.test(w.address.trim())
    );
  }, [ethWalletAddress, connectedWallets]);

  // Detect ?verifyHuman=1 from mobile QR deep-link on mount
  useEffect(() => {
    if (typeof window === "undefined") return;
    const params = new URLSearchParams(window.location.search);
    if (params.get("verifyHuman") === "1") {
      setWantsVerifyHuman(true);
    }
  }, []);

  // Reset stuck redirect state if user navigates back via bfcache
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onPageShow = () => setStarting(false);
    window.addEventListener("pageshow", onPageShow);
    return () => {
      window.removeEventListener("pageshow", onPageShow);
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = null;
      }
    };
  }, []);

  const emitStatus = useCallback((next: HumanityStatusPayload) => {
    onStatusChangeRef.current?.(next);
    if (typeof window !== "undefined") {
      window.dispatchEvent(
        new CustomEvent<HumanityStatusPayload>(HUMANITY_STATUS_UPDATED_EVENT, {
          detail: next,
        })
      );
    }
  }, []);

  const loadStatus = useCallback(
    async (signal?: AbortSignal, silent = false) => {
      if (!ready || !privyClientConfigured) return;
      if (!authenticated) {
        setStatus(null);
        setLoadError(null);
        setLoading(false);
        return;
      }
      if (silent) setChecking(true);
      else {
        setLoading(true);
        setLoadError(null);
      }

      try {
        const token = await getAccessToken();
        if (!token || signal?.aborted) {
          if (!signal?.aborted) {
            setLoading(false);
            setChecking(false);
          }
          return;
        }
        const res = await fetch("/api/v1/humanity/status", {
          method: "GET",
          headers: { Authorization: `Bearer ${token}` },
          cache: "no-store",
          signal,
        });
        if (!res.ok) {
          throw new Error(
            `Unable to load Proof of Humanity status (${res.status}).`
          );
        }
        const data = (await res.json()) as HumanityStatusPayload;
        if (!signal?.aborted) {
          setLoadError(null);
          setStatus(data);
          emitStatus(data);
          if (data.humanityVerified) {
            setShowMobileQr(false);
            setAwaitingVerifyReturn(false);
          }
        }
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") return;
        if (!signal?.aborted && !silent) {
          setLoadError(
            err instanceof Error
              ? err.message
              : "Unable to load Proof of Humanity status."
          );
        }
      } finally {
        if (!signal?.aborted) {
          setLoading(false);
          setChecking(false);
        }
      }
    },
    [ready, privyClientConfigured, authenticated, getAccessToken, emitStatus]
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadStatus(controller.signal, false);
    return () => controller.abort();
  }, [loadStatus]);

  // Stay synced when another component (e.g. UserBadgesPanel) completes verification
  useEffect(() => {
    if (!authenticated || typeof window === "undefined") return;
    const onUpdate = (ev: Event) => {
      const next = (ev as CustomEvent<HumanityStatusPayload>).detail;
      if (!next || typeof next.verified !== "boolean") return;
      setLoadError(null);
      setStatus(next);
      if (next.humanityVerified) {
        setShowMobileQr(false);
        setAwaitingVerifyReturn(false);
      }
    };
    window.addEventListener(HUMANITY_STATUS_UPDATED_EVENT, onUpdate);
    return () =>
      window.removeEventListener(HUMANITY_STATUS_UPDATED_EVENT, onUpdate);
  }, [authenticated]);

  // Poll status on window focus / tab visibility ONLY while QR panel is open or awaiting hand scan
  useEffect(() => {
    const hasPending = showMobileQr || awaitingVerifyReturn;
    if (!authenticated || !hasPending || status?.humanityVerified) return;

    const triggerPoll = () => {
      const now = Date.now();
      if (now - lastPollAtRef.current < 2_000) return;
      lastPollAtRef.current = now;
      void loadStatus(undefined, true);
    };
    const onFocus = () => triggerPoll();
    const onVisibility = () => {
      if (document.visibilityState === "visible") triggerPoll();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [
    authenticated,
    showMobileQr,
    awaitingVerifyReturn,
    status?.humanityVerified,
    loadStatus,
  ]);

  const effectiveReturnTo = useMemo(() => {
    if (returnTo && returnTo.startsWith("/") && !returnTo.startsWith("//")) {
      return returnTo;
    }
    if (typeof window !== "undefined") {
      const path = window.location.pathname;
      if (path.startsWith("/profile")) return "/profile#humanity-verification";
      if (path.startsWith("/humanity")) return "/humanity";
    }
    return "/profile#humanity-verification";
  }, [returnTo]);

  const handleStartHumanity = useCallback(async () => {
    if (starting) return;
    setError(null);
    setNotice(null);
    setGitcoinErrorCode(null);
    setStarting(true);
    setAwaitingVerifyReturn(true);

    try {
      const token = await getAccessToken();
      if (!token) {
        setError("Sign in again to start Humanity Protocol verification.");
        setStarting(false);
        setAwaitingVerifyReturn(false);
        return;
      }
      const res = await fetch("/api/v1/humanity/start", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ returnTo: effectiveReturnTo }),
      });
      const data = (await res.json().catch(() => null)) as {
        authorizeUrl?: string;
        error?: string;
      } | null;
      if (!res.ok || !isSafeHttpsUrl(data?.authorizeUrl)) {
        setError(
          data?.error ||
            `Unable to start Humanity Protocol verification (${res.status}).`
        );
        setStarting(false);
        setAwaitingVerifyReturn(false);
        return;
      }
      window.location.assign(data.authorizeUrl);
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "Network error starting Humanity Protocol verification."
      );
      setStarting(false);
      setAwaitingVerifyReturn(false);
    }
  }, [starting, getAccessToken, effectiveReturnTo]);

  // Auto-start Humanity hand scan flow when arriving via ?verifyHuman=1 (mobile QR handoff)
  useEffect(() => {
    if (!authenticated || !wantsVerifyHuman || loading || !status) return;
    if (handledAutoStartRef.current) return;
    handledAutoStartRef.current = true;

    cardRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
    setHighlightCard(true);
    const timer = window.setTimeout(() => setHighlightCard(false), 4000);

    if (!status.humanityVerified) {
      if (status.humanityConfigured) {
        setNotice("Starting Humanity Protocol hand scan verification…");
        void handleStartHumanity();
      } else {
        setNotice(
          "Humanity Protocol hand scan is not configured yet. You can verify in your browser with Gitcoin Passport below."
        );
        verifyBtnRef.current?.focus();
      }
    }

    return () => window.clearTimeout(timer);
  }, [authenticated, wantsVerifyHuman, loading, status, handleStartHumanity]);

  const handleVerifyGitcoin = async () => {
    if (verifyingGitcoin) return;
    setError(null);
    setNotice(null);
    setGitcoinErrorCode(null);
    setVerifyingGitcoin(true);

    try {
      const token = await getAccessToken();
      if (!token) {
        setError("Sign in again to verify your Gitcoin Passport.");
        return;
      }
      const res = await fetch("/api/v1/humanity/gitcoin/verify", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          ...(ethWalletAddress && /^0x[0-9a-fA-F]{40}$/.test(ethWalletAddress)
            ? { address: ethWalletAddress }
            : {}),
        }),
      });
      const data = (await res.json().catch(() => null)) as {
        ok?: boolean;
        score?: number;
        threshold?: number;
        error?: string;
        code?: string;
        humanVerification?: HumanityStatusPayload;
      } | null;

      if (!res.ok) {
        const code = data?.code ?? null;
        setGitcoinErrorCode(code);
        setError(
          data?.error ||
            `Gitcoin Passport verification failed (${res.status}).`
        );
        if (code === "GITCOIN_NO_ETH_WALLET") {
          linkWallet({ walletChainType: "ethereum-only" });
        }
        return;
      }

      if (data?.humanVerification) {
        setStatus(data.humanVerification);
        emitStatus(data.humanVerification);
      } else {
        await loadStatus(undefined, true);
      }

      const scoreText =
        typeof data?.score === "number"
          ? ` (score ${data.score.toFixed(1)} / ${data.threshold ?? 20})`
          : "";
      setNotice(
        `✓ Gitcoin Passport verified${scoreText}! Your 🪪 Gitcoin Passport badge and Prize Pool payout eligibility are now unlocked.`
      );
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "Network error during Gitcoin Passport verification."
      );
    } finally {
      setVerifyingGitcoin(false);
    }
  };

  const handleCopyMobileLink = async () => {
    try {
      await navigator.clipboard.writeText(MOBILE_VERIFY_URL);
      setCopiedLink(true);
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
      }
      copiedTimerRef.current = window.setTimeout(() => {
        copiedTimerRef.current = null;
        setCopiedLink(false);
      }, 2000);
    } catch {
      /* clipboard may be blocked in insecure contexts */
    }
  };

  if (!privyClientConfigured) {
    return (
      <div
        ref={cardRef}
        id={id}
        className="card border-2 border-zinc-900 bg-white p-4 text-xs text-zinc-600"
      >
        Authentication is not configured on this deployment.
      </div>
    );
  }

  if (!ready) {
    return (
      <div
        ref={cardRef}
        id={id}
        className="card border-2 border-zinc-900 bg-white p-4 text-xs text-zinc-500"
      >
        Loading Proof of Humanity verification status…
      </div>
    );
  }

  if (!authenticated) {
    return (
      <div
        ref={cardRef}
        id={id}
        className="card space-y-3 border-2 border-zinc-900 bg-white p-4 text-xs text-zinc-900"
      >
        <div className="text-sm font-black text-zinc-900">
          🖐️ Proof of Humanity Verification
        </div>
        <p className="leading-relaxed text-zinc-600">
          {wantsVerifyHuman
            ? "Sign in with the same Comment Protocol account you use on desktop — Humanity Protocol hand scan verification will start automatically right after sign-in."
            : "Sign in to verify you are a unique human with Humanity Protocol (palm scan) or Gitcoin / Human Passport (score 20+). Verification unlocks Prize Pool payout eligibility past 100 comments and syncs across Comment Protocol & TopNews."}
        </p>
        <button
          type="button"
          onClick={() => login()}
          className="cursor-pointer border-2 border-zinc-900 bg-blue-700 px-3.5 py-1.5 text-xs font-black text-white shadow-[2px_2px_0_#18181b] hover:bg-blue-800"
        >
          Sign In to Verify Humanity
        </button>
      </div>
    );
  }

  if (loading && !status) {
    return (
      <div
        ref={cardRef}
        id={id}
        className="card border-2 border-zinc-900 bg-white p-4 text-xs text-zinc-500"
      >
        Loading Proof of Humanity verification status…
      </div>
    );
  }

  if (!status) {
    return (
      <div
        ref={cardRef}
        id={id}
        className="card space-y-2 border-2 border-zinc-900 bg-white p-4 text-xs"
      >
        <p className="font-semibold text-red-700">
          {loadError || "Unable to load Proof of Humanity verification status."}
        </p>
        <button
          type="button"
          onClick={() => void loadStatus(undefined, false)}
          className="cursor-pointer rounded border border-zinc-400 bg-white px-2.5 py-1 text-[11px] font-semibold text-zinc-800 hover:bg-zinc-100"
        >
          Retry
        </button>
      </div>
    );
  }

  const limit = status.threshold || 100;
  const usedPct = Math.min(100, Math.round((status.commentCount / limit) * 100));
  const requiresVerification = Boolean(
    status.required ||
      status.requiresVerification ||
      (!status.verified && status.commentCount >= limit)
  );
  const humanityDone = Boolean(status.humanityVerified);
  const gitcoinDone = Boolean(status.gitcoinVerified);
  const gitcoinThreshold = status.gitcoinThreshold || 20;

  return (
    <div
      ref={cardRef}
      id={id}
      className={`card rounded border-2 p-4 text-xs transition-shadow ${
        highlightCard
          ? "border-emerald-700 ring-2 ring-emerald-600/30"
          : status.verified
            ? "border-emerald-700 bg-emerald-50/40"
            : requiresVerification
              ? "border-red-600 bg-red-50/40"
              : "border-zinc-900 bg-white"
      }`}
    >
      {/* Top Status & Progress Row */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-[240px] flex-1">
          <div className="text-sm font-black text-zinc-900">
            🖐️ Proof of Humanity Verification (Humanity Protocol or Gitcoin
            Passport)
          </div>

          {status.verified ? (
            <p className="mt-1 leading-relaxed text-emerald-800">
              ✓ Verified human — eligible for daily USDC Prize Pool payouts past{" "}
              {limit} comments across Comment Protocol &amp; TopNews!
              {humanityDone && gitcoinDone ? (
                <>
                  {" "}
                  Both <strong>🖐️ Humanity Verified</strong> and{" "}
                  <strong>🪪 Gitcoin Passport</strong> badges are unlocked.
                </>
              ) : humanityDone ? (
                <>
                  {" "}
                  <strong>🖐️ Humanity Verified</strong> badge unlocked
                  {status.humanityVerifiedAt
                    ? ` (${new Date(status.humanityVerifiedAt).toLocaleDateString()})`
                    : ""}
                  . You can also verify with{" "}
                  <strong>🪪 Gitcoin Passport</strong> to earn its badge too.
                </>
              ) : (
                <>
                  {" "}
                  <strong>🪪 Gitcoin Passport</strong> badge unlocked
                  {typeof status.gitcoinScore === "number"
                    ? ` (score ${status.gitcoinScore.toFixed(1)} / ${gitcoinThreshold})`
                    : ""}
                  . You can also add a <strong>🖐️ Humanity Protocol</strong>{" "}
                  hand scan to earn its badge too.
                </>
              )}
            </p>
          ) : (
            <>
              <p
                className={`mt-1 leading-relaxed ${
                  requiresVerification
                    ? "font-medium text-red-800"
                    : "text-zinc-600"
                }`}
              >
                {requiresVerification ? (
                  <>
                    You&apos;ve posted{" "}
                    <strong>{status.commentCount} comments</strong> (past{" "}
                    {limit}). You can keep commenting — verify with{" "}
                    <strong>🖐️ Humanity Protocol (hand scan)</strong> or{" "}
                    <strong>
                      🪪 Gitcoin Passport (browser, score {gitcoinThreshold}+)
                    </strong>{" "}
                    to stay eligible for daily USDC Prize Pool payouts.
                  </>
                ) : (
                  <>
                    <strong>
                      {status.commentCount} / {limit}
                    </strong>{" "}
                    comments ({status.remainingFreeComments} left before Proof
                    of Humanity is required for Prize Pool payouts). Verify
                    early with <strong>🖐️ Humanity Protocol</strong> or{" "}
                    <strong>🪪 Gitcoin Passport</strong> — each unlocks its own
                    commenter emoji badge!
                  </>
                )}
              </p>

              {/* 100-comment Prize Pool Payout Progress Bar */}
              <div className="mt-2 max-w-sm">
                <div className="mb-1 flex justify-between text-[10px] font-semibold text-zinc-600">
                  <span>Prize Pool Free-Comment Threshold</span>
                  <span>
                    {status.commentCount} / {limit} ({usedPct}%)
                  </span>
                </div>
                <div className="h-2 overflow-hidden rounded-full bg-zinc-200">
                  <div
                    className={`h-full transition-all duration-300 ${
                      requiresVerification
                        ? "bg-red-600"
                        : usedPct >= 85
                          ? "bg-amber-500"
                          : "bg-blue-700"
                    }`}
                    style={{ width: `${usedPct}%` }}
                  />
                </div>
              </div>
            </>
          )}
        </div>

        {/* Refresh Button */}
        <button
          type="button"
          disabled={checking}
          onClick={() => void loadStatus(undefined, true)}
          className="cursor-pointer rounded border border-zinc-300 bg-white px-2.5 py-1 text-[11px] font-semibold text-zinc-700 hover:bg-zinc-100 disabled:cursor-wait"
        >
          {checking ? "Checking…" : "↻ Refresh"}
        </button>
      </div>

      {/* Two Verification Options Grid */}
      <div className="mt-3.5 grid grid-cols-1 gap-3 md:grid-cols-2">
        {/* Option 1: Humanity Protocol Hand Scan */}
        <div
          className={`flex flex-col justify-between gap-2.5 rounded border p-3 ${
            humanityDone
              ? "border-emerald-400 bg-emerald-50/70"
              : "border-zinc-300 bg-zinc-50/70"
          }`}
        >
          <div>
            <div className="flex items-center justify-between gap-2">
              <span className="font-bold text-zinc-900">
                🖐️ Option 1: Humanity Protocol Hand Scan
              </span>
              {humanityDone ? (
                <span className="rounded-full border border-emerald-400 bg-emerald-100 px-2 py-0.5 text-[10px] font-bold text-emerald-800">
                  ✓ Verified
                </span>
              ) : null}
            </div>
            <p className="mt-1 text-[11px] leading-snug text-zinc-600">
              Zero-knowledge palm scan via the Humanity app. Unlocks the{" "}
              <strong>🖐️ Humanity Verified</strong> badge and works across
              Comment Protocol &amp; TopNews.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {humanityDone ? (
              <span className="text-[11px] font-semibold text-emerald-800">
                ✓ Palm scan active
                {status.humanityExpiresAt
                  ? ` · valid until ${new Date(status.humanityExpiresAt).toLocaleDateString()}`
                  : ""}
              </span>
            ) : (
              <>
                <button
                  ref={verifyBtnRef}
                  type="button"
                  disabled={starting || !status.humanityConfigured}
                  onClick={() => void handleStartHumanity()}
                  title={
                    status.humanityConfigured
                      ? "Verify your palm scan via Humanity Protocol"
                      : "Humanity Protocol client credentials are not configured on this server yet"
                  }
                  className="cursor-pointer rounded bg-emerald-700 px-3 py-1.5 text-[11px] font-bold text-white hover:bg-emerald-800 disabled:cursor-not-allowed disabled:bg-zinc-400"
                >
                  {starting
                    ? "Opening Humanity…"
                    : status.humanityConfigured
                      ? "🖐️ Verify Hand Scan"
                      : "🖐️ Humanity Setup Pending"}
                </button>
                <button
                  type="button"
                  onClick={() => setShowMobileQr((prev) => !prev)}
                  className="cursor-pointer rounded border border-zinc-300 bg-white px-2.5 py-1.5 text-[11px] font-semibold text-zinc-800 hover:bg-zinc-100"
                >
                  {showMobileQr ? "Hide Mobile QR" : "📱 Scan on Mobile"}
                </button>
              </>
            )}
          </div>
        </div>

        {/* Option 2: Gitcoin / Human Passport */}
        <div
          className={`flex flex-col justify-between gap-2.5 rounded border p-3 ${
            gitcoinDone
              ? "border-blue-400 bg-blue-50/70"
              : "border-zinc-300 bg-zinc-50/70"
          }`}
        >
          <div>
            <div className="flex items-center justify-between gap-2">
              <span className="font-bold text-zinc-900">
                🪪 Option 2: Gitcoin / Human Passport
              </span>
              {gitcoinDone ? (
                <span className="rounded-full border border-blue-300 bg-blue-100 px-2 py-0.5 text-[10px] font-bold text-blue-800">
                  ✓ Score{" "}
                  {typeof status.gitcoinScore === "number"
                    ? status.gitcoinScore.toFixed(1)
                    : `${gitcoinThreshold}+`}
                </span>
              ) : null}
            </div>
            <p className="mt-1 text-[11px] leading-snug text-zinc-600">
              Verify right in your browser with an Ethereum wallet holding a
              Human Passport score of <strong>{gitcoinThreshold}+</strong>.
              Unlocks the <strong>🪪 Gitcoin Passport</strong> badge.
            </p>
            {typeof status.gitcoinScore === "number" && !gitcoinDone ? (
              <p className="mt-1 text-[11px] font-semibold text-amber-800">
                Last score: {status.gitcoinScore.toFixed(1)} /{" "}
                {gitcoinThreshold} required
              </p>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {gitcoinDone ? (
              <span className="text-[11px] font-semibold text-blue-800">
                ✓ Passport score{" "}
                {typeof status.gitcoinScore === "number"
                  ? `${status.gitcoinScore.toFixed(1)} / ${gitcoinThreshold}`
                  : `≥ ${gitcoinThreshold}`}
                {status.gitcoinExpiresAt
                  ? ` · valid until ${new Date(status.gitcoinExpiresAt).toLocaleDateString()}`
                  : ""}
              </span>
            ) : (
              <>
                <button
                  type="button"
                  disabled={verifyingGitcoin || !status.gitcoinConfigured}
                  onClick={() => void handleVerifyGitcoin()}
                  title={
                    status.gitcoinConfigured
                      ? `Verify your unique human score (${gitcoinThreshold}+) via Gitcoin / Human Passport`
                      : "Gitcoin Passport API key is not configured on this server yet"
                  }
                  className="cursor-pointer rounded bg-blue-700 px-3 py-1.5 text-[11px] font-bold text-white hover:bg-blue-800 disabled:cursor-not-allowed disabled:bg-zinc-400"
                >
                  {verifyingGitcoin
                    ? "Checking Passport…"
                    : status.gitcoinConfigured
                      ? "🪪 Verify Gitcoin Passport"
                      : "🪪 Gitcoin Setup Pending"}
                </button>
                {!hasEvmWallet ? (
                  <button
                    type="button"
                    onClick={() =>
                      linkWallet({ walletChainType: "ethereum-only" })
                    }
                    className="cursor-pointer rounded border border-zinc-400 bg-white px-2.5 py-1.5 text-[11px] font-semibold text-zinc-800 hover:bg-zinc-100"
                  >
                    + Link EVM Wallet
                  </button>
                ) : null}
              </>
            )}
          </div>
        </div>
      </div>

      {/* Expandable Mobile QR Panel */}
      {!humanityDone && showMobileQr ? (
        <div className="mt-3 flex flex-wrap items-center gap-3.5 rounded border border-zinc-300 bg-zinc-50 p-3">
          <div className="shrink-0 rounded border border-zinc-300 bg-white p-1.5 leading-none">
            <svg
              xmlns="http://www.w3.org/2000/svg"
              viewBox="0 0 35 35"
              width="116"
              height="116"
              shapeRendering="crispEdges"
              role="img"
              aria-label="QR code to open Humanity Protocol hand scan verification on your phone"
            >
              <path fill="#ffffff" d="M0 0h35v35H0z" />
              <path stroke="#000000" d={MOBILE_VERIFY_QR_PATH} />
            </svg>
          </div>
          <div className="min-w-[210px] flex-1 space-y-2 text-[11px] text-zinc-700">
            <div className="font-bold text-zinc-900">
              📱 Scan with your phone camera
            </div>
            <ol className="ml-4 list-decimal space-y-0.5 leading-relaxed">
              <li>
                Scan this QR code on your phone to open{" "}
                <span className="font-mono text-[10px]">
                  commentprotocol.com/humanity
                </span>
                .
              </li>
              <li>
                Sign into the same account — hand scan verification starts
                automatically.
              </li>
              <li>
                Complete your palm scan in the Humanity app — this page updates
                automatically when you return.
              </li>
            </ol>
            <div className="flex flex-wrap items-center gap-2 pt-0.5">
              <button
                type="button"
                onClick={() => void handleCopyMobileLink()}
                className="cursor-pointer rounded border border-zinc-300 bg-white px-2.5 py-1 text-[11px] font-semibold text-zinc-800 hover:bg-zinc-100"
              >
                {copiedLink ? "✓ Link Copied" : "Copy Mobile Link"}
              </button>
              <button
                type="button"
                disabled={checking}
                onClick={() => void loadStatus(undefined, true)}
                className="cursor-pointer rounded border border-blue-300 bg-blue-50 px-2.5 py-1 text-[11px] font-bold text-blue-700 hover:bg-blue-100 disabled:cursor-wait"
              >
                {checking ? "Checking…" : "↻ I Finished on Phone"}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {/* Feedback Banners */}
      {notice ? (
        <div className="mt-3 rounded border border-emerald-300 bg-emerald-50 px-3 py-2 text-[11px] font-semibold text-emerald-900">
          {notice}
        </div>
      ) : null}

      {error ? (
        <div className="mt-3 rounded border border-red-300 bg-red-50 px-3 py-2 text-[11px] text-red-800">
          <span>{error}</span>
          {gitcoinErrorCode === "GITCOIN_NO_ETH_WALLET" ? (
            <>
              {" "}
              <button
                type="button"
                onClick={() => linkWallet({ walletChainType: "ethereum-only" })}
                className="cursor-pointer font-bold text-blue-700 underline"
              >
                Link EVM Wallet →
              </button>
            </>
          ) : null}
          {gitcoinErrorCode === "GITCOIN_SCORE_TOO_LOW" ||
          gitcoinErrorCode === "GITCOIN_CREDENTIAL_EXPIRED" ? (
            <>
              {" "}
              <a
                href={GITCOIN_PASSPORT_APP_URL}
                target="_blank"
                rel="noopener noreferrer"
                className="font-bold text-blue-700 underline"
              >
                Open app.passport.xyz →
              </a>
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
