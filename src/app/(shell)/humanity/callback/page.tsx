"use client";

import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { AppShell } from "@/components/app-shell";
import { SiteHeader } from "@/components/site-header";
import { useAppAuth } from "@/components/app-auth-context";
import {
  HUMANITY_STATUS_UPDATED_EVENT,
  type HumanityStatusPayload,
} from "@/components/humanity-verify-widget";

type CallbackResult = {
  ok: true;
  humanityVerified: true;
  palmVerified?: boolean;
  isHuman?: boolean;
  verifiedAt?: string;
  expiresAt?: string;
  returnTo?: string;
  humanVerification?: HumanityStatusPayload;
};

function sanitizeRelativeReturnTo(raw?: string | null): string {
  const trimmed = (raw || "").trim();
  if (!trimmed || !trimmed.startsWith("/") || trimmed.startsWith("//")) {
    return "/profile";
  }
  if (/[\r\n\0\\]/.test(trimmed) || trimmed.length > 512) {
    return "/profile";
  }
  return trimmed;
}

function isSafeHttpsUrl(raw?: string | null): raw is string {
  if (!raw) return false;
  try {
    const u = new URL(raw);
    return u.protocol === "https:";
  } catch {
    return false;
  }
}

function HumanityCallbackContent() {
  const searchParams = useSearchParams();
  const router = useRouter();
  const { ready, authenticated, login, getAccessToken } = useAppAuth();

  const code = (searchParams.get("code") || "").trim();
  const state = (searchParams.get("state") || "").trim();
  const oauthError = (searchParams.get("error") || "").trim();
  const oauthErrorDesc = (searchParams.get("error_description") || "").trim();

  const [status, setStatus] = useState<
    "loading" | "success" | "error" | "auth_required"
  >("loading");
  const [result, setResult] = useState<CallbackResult | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [retrying, setRetrying] = useState(false);

  const submittedRef = useRef(false);
  const mountedRef = useRef(true);
  const redirectTimerRef = useRef<number | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    const onPageShow = () => setRetrying(false);
    window.addEventListener("pageshow", onPageShow);
    return () => {
      mountedRef.current = false;
      window.removeEventListener("pageshow", onPageShow);
      if (redirectTimerRef.current !== null) {
        window.clearTimeout(redirectTimerRef.current);
        redirectTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (oauthError) {
      setStatus("error");
      setErrorMessage(
        oauthErrorDesc || `Humanity Protocol returned an error: ${oauthError}`
      );
      return;
    }

    if (!code || !state) {
      setStatus("error");
      setErrorMessage(
        "Missing Humanity Protocol authorization code or state. Please start hand scan verification again from your Profile or /humanity."
      );
      return;
    }

    if (!ready) return;

    if (!authenticated) {
      setStatus("auth_required");
      return;
    }

    if (submittedRef.current) return;
    submittedRef.current = true;
    setStatus("loading");

    let cancelled = false;

    void (async () => {
      try {
        const token = await getAccessToken();
        if (cancelled || !mountedRef.current) return;
        if (!token) {
          submittedRef.current = false;
          setStatus("auth_required");
          return;
        }

        const res = await fetch("/api/v1/humanity/complete", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ code, state }),
        });

        const data = (await res.json().catch(() => null)) as
          | (CallbackResult & { error?: string; code?: string })
          | null;

        if (cancelled || !mountedRef.current) return;

        if (!res.ok || !data?.ok) {
          setStatus("error");
          setErrorCode(data?.code ?? null);
          setErrorMessage(
            data?.error ||
              `Could not complete Humanity Protocol verification (${res.status}).`
          );
          return;
        }

        if (data.humanVerification && typeof window !== "undefined") {
          window.dispatchEvent(
            new CustomEvent<HumanityStatusPayload>(
              HUMANITY_STATUS_UPDATED_EVENT,
              { detail: data.humanVerification }
            )
          );
        }

        setResult(data);
        setStatus("success");

        const dest = sanitizeRelativeReturnTo(data.returnTo);
        if (redirectTimerRef.current !== null) {
          window.clearTimeout(redirectTimerRef.current);
        }
        redirectTimerRef.current = window.setTimeout(() => {
          redirectTimerRef.current = null;
          if (!cancelled && mountedRef.current) {
            router.replace(dest);
          }
        }, 1800);
      } catch (err) {
        if (cancelled || !mountedRef.current) return;
        setStatus("error");
        setErrorMessage(
          err instanceof Error
            ? err.message
            : "Could not complete Humanity Protocol verification."
        );
      }
    })();

    return () => {
      cancelled = true;
      if (redirectTimerRef.current !== null) {
        window.clearTimeout(redirectTimerRef.current);
        redirectTimerRef.current = null;
      }
    };
  }, [
    ready,
    authenticated,
    code,
    state,
    oauthError,
    oauthErrorDesc,
    getAccessToken,
    router,
  ]);

  const safeDest = sanitizeRelativeReturnTo(result?.returnTo);

  const handleRetry = useCallback(async () => {
    if (retrying) return;
    setRetrying(true);
    try {
      const token = await getAccessToken().catch(() => null);
      if (!mountedRef.current) return;
      if (!token) {
        setRetrying(false);
        login();
        return;
      }
      const res = await fetch("/api/v1/humanity/start", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ returnTo: "/profile" }),
      });
      const data = (await res.json().catch(() => null)) as {
        authorizeUrl?: string;
        error?: string;
      } | null;
      if (!mountedRef.current) return;
      if (!res.ok || !isSafeHttpsUrl(data?.authorizeUrl)) {
        setErrorMessage(
          data?.error || "Unable to restart Humanity Protocol verification."
        );
        setRetrying(false);
        return;
      }
      window.location.assign(data.authorizeUrl);
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMessage(
        err instanceof Error
          ? err.message
          : "Unable to restart Humanity Protocol verification."
      );
      setRetrying(false);
    }
  }, [retrying, getAccessToken, login]);

  return (
    <div className="mx-auto max-w-xl">
      <div className="card space-y-4 border-2 border-zinc-900 bg-white p-5 text-xs text-zinc-900">
        <h1 className="text-base font-black text-zinc-900">
          🖐️ Humanity Protocol Hand Scan Verification
        </h1>

        {status === "loading" ? (
          <p className="leading-relaxed text-zinc-600">
            Verifying your Humanity Protocol palm scan credential…
          </p>
        ) : null}

        {status === "auth_required" ? (
          <div className="space-y-3">
            <p className="leading-relaxed text-zinc-600">
              Sign in to your Comment Protocol account to finish linking your
              Humanity Protocol hand scan verification.
            </p>
            <button
              type="button"
              onClick={() => login()}
              className="cursor-pointer border-2 border-zinc-900 bg-blue-700 px-4 py-1.5 text-xs font-black text-white shadow-[2px_2px_0_#18181b] hover:bg-blue-800"
            >
              Sign In / Connect Account
            </button>
          </div>
        ) : null}

        {status === "success" ? (
          <div className="space-y-3">
            <div className="rounded border border-emerald-400 bg-emerald-50 p-3 font-bold text-emerald-900">
              ✓ Hand scan verified! Your Prize Pool payout eligibility and 🖐️
              Humanity Verified badge are now unlocked.
            </div>
            <p className="text-zinc-600">
              Redirecting you back…{" "}
              <Link
                href={safeDest}
                className="font-bold text-blue-700 underline"
              >
                Continue now →
              </Link>
            </p>
          </div>
        ) : null}

        {status === "error" ? (
          <div className="space-y-3">
            <div className="rounded border border-red-300 bg-red-50 p-3 leading-relaxed text-red-800">
              {errorMessage || "Verification could not be completed."}
            </div>

            {errorCode === "HUMANITY_PALM_NOT_VERIFIED" ? (
              <p className="leading-relaxed text-zinc-600">
                To complete your hand scan, open{" "}
                <a
                  href="https://app.humanity.org"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="font-bold text-blue-700 underline"
                >
                  Humanity Protocol (app.humanity.org)
                </a>
                , finish your palm scan enrollment, then click Retry below.{" "}
                <strong className="text-zinc-900">
                  Device not supported by the Humanity app?
                </strong>{" "}
                You can verify right in your browser with{" "}
                <Link
                  href="/humanity"
                  className="font-bold text-emerald-700 underline"
                >
                  🪪 Gitcoin Passport
                </Link>{" "}
                instead.
              </p>
            ) : null}

            <div className="flex flex-wrap items-center gap-3">
              <button
                type="button"
                disabled={retrying}
                onClick={() => void handleRetry()}
                className="cursor-pointer rounded bg-blue-700 px-3 py-1.5 text-xs font-bold text-white hover:bg-blue-800 disabled:cursor-wait disabled:opacity-60"
              >
                {retrying ? "Redirecting…" : "🖐️ Retry Hand Scan Verification"}
              </button>
              <Link
                href="/profile"
                className="font-semibold text-zinc-700 underline hover:text-zinc-900"
              >
                Back to Profile
              </Link>
              <Link
                href="/humanity"
                className="font-semibold text-zinc-700 underline hover:text-zinc-900"
              >
                Proof of Humanity Options
              </Link>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}

export default function HumanityCallbackPage() {
  return (
    <AppShell wide>
      <SiteHeader bottomPrivacy={false} />
      <Suspense
        fallback={
          <div className="mx-auto max-w-xl">
            <div className="card border-2 border-zinc-900 bg-white p-5 text-xs text-zinc-600">
              Verifying your Humanity Protocol palm scan credential…
            </div>
          </div>
        }
      >
        <HumanityCallbackContent />
      </Suspense>
    </AppShell>
  );
}
