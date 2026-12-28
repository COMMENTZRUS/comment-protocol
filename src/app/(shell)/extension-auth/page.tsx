"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { AppShell } from "@/components/app-shell";
import { useAppAuth } from "@/components/app-auth-context";

type AuthStage =
  | "init"
  | "confirm"
  | "invalid"
  | "needs_login"
  | "minting"
  | "connected"
  | "error";

function truncatePubkey(pk: string): string {
  if (pk.length <= 16) return pk;
  return `${pk.slice(0, 8)}…${pk.slice(-6)}`;
}

export default function ExtensionAuthPage() {
  const {
    ready,
    authenticated,
    user,
    solanaWalletAddress,
    ethWalletAddress,
    login,
    logout,
    getAccessToken,
  } = useAppAuth();
  const [extPubkey, setExtPubkey] = useState("");
  const [stateParam, setStateParam] = useState("");
  const [useCodeFlow, setUseCodeFlow] = useState(false);
  const [stage, setStage] = useState<AuthStage>("init");
  const [errMsg, setErrMsg] = useState<string | null>(null);
  const [username, setUsername] = useState<string | null>(null);
  const mintedRef = useRef(false);
  const scrubTimerRef = useRef<number | null>(null);

  const scrubLocationHash = useCallback(() => {
    if (typeof window === "undefined") return;
    if (scrubTimerRef.current !== null) {
      window.clearTimeout(scrubTimerRef.current);
      scrubTimerRef.current = null;
    }
    try {
      window.history.replaceState(null, "", window.location.pathname);
    } catch {
      /* ignore history restrictions */
    }
  }, []);

  useEffect(() => {
    return () => {
      if (scrubTimerRef.current !== null) {
        window.clearTimeout(scrubTimerRef.current);
        scrubTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    const sp = new URLSearchParams(window.location.search);
    const pk = (sp.get("ext_pubkey") ?? "").trim();
    const st = (sp.get("state") ?? "").trim();
    const cf = sp.get("code_flow") === "1";
    if (
      !pk ||
      !st ||
      pk.length < 32 ||
      pk.length > 64 ||
      st.length < 16 ||
      st.length > 128
    ) {
      setStage("invalid");
      return;
    }
    setExtPubkey(pk);
    setStateParam(st);
    setUseCodeFlow(cf);
  }, []);

  // Load account username for explicit approval display without auto-minting.
  useEffect(() => {
    if (!ready || !authenticated) {
      setUsername(null);
      return;
    }
    let active = true;
    void (async () => {
      try {
        const token = await getAccessToken();
        if (!token || !active) return;
        const res = await fetch("/api/me", {
          headers: { Authorization: `Bearer ${token}` },
          cache: "no-store",
        });
        if (!res.ok || !active) return;
        const data = (await res.json().catch(() => null)) as {
          username?: string | null;
        } | null;
        if (active && data?.username) {
          setUsername(data.username);
        }
      } catch {
        /* non-fatal; fallback to Privy account label */
      }
    })();
    return () => {
      active = false;
    };
  }, [ready, authenticated, getAccessToken]);

  useEffect(() => {
    if (
      stage === "invalid" ||
      stage === "minting" ||
      stage === "connected" ||
      stage === "error" ||
      !extPubkey ||
      !stateParam
    ) {
      return;
    }
    if (!ready) return;
    if (!authenticated) {
      mintedRef.current = false;
      setStage("needs_login");
      return;
    }
    setStage("confirm");
  }, [ready, authenticated, extPubkey, stateParam, stage]);

  const approveAndConnect = useCallback(async () => {
    if (!extPubkey || !stateParam || mintedRef.current) return;
    mintedRef.current = true;
    setStage("minting");
    setErrMsg(null);
    try {
      const token = await getAccessToken();
      if (!token) {
        throw new Error("Could not read access token. Please sign in again.");
      }

      let frag: URLSearchParams;
      if (useCodeFlow) {
        const res = await fetch("/api/v1/extension/session/code", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ extPubkey, state: stateParam }),
        });
        const json = (await res.json().catch(() => null)) as {
          code?: string;
          user?: { username?: string | null };
          error?: string;
        } | null;
        if (!res.ok || !json?.code) {
          throw new Error(json?.error ?? `Session setup failed (${res.status})`);
        }
        if (json.user?.username) {
          setUsername(json.user.username);
        }
        frag = new URLSearchParams({
          state: stateParam,
          code: json.code,
        });
      } else {
        const res = await fetch("/api/v1/extension/session", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ extPubkey }),
        });
        const json = (await res.json().catch(() => null)) as {
          sessionToken?: string;
          user?: { username?: string | null };
          error?: string;
        } | null;
        if (!res.ok || !json?.sessionToken) {
          throw new Error(json?.error ?? `Session setup failed (${res.status})`);
        }
        if (json.user?.username) {
          setUsername(json.user.username);
        }
        frag = new URLSearchParams({
          state: stateParam,
          token: json.sessionToken,
        });
      }

      window.location.hash = frag.toString();
      setStage("connected");

      if (scrubTimerRef.current !== null) {
        window.clearTimeout(scrubTimerRef.current);
      }
      scrubTimerRef.current = window.setTimeout(() => {
        scrubTimerRef.current = null;
        scrubLocationHash();
      }, 1500);
    } catch (err) {
      mintedRef.current = false;
      setErrMsg(
        err instanceof Error ? err.message : "Could not connect extension."
      );
      setStage("error");
    }
  }, [extPubkey, stateParam, useCodeFlow, getAccessToken, scrubLocationHash]);

  const handleSwitchAccount = useCallback(async () => {
    scrubLocationHash();
    mintedRef.current = false;
    setErrMsg(null);
    setUsername(null);
    await logout();
    setStage("needs_login");
  }, [logout, scrubLocationHash]);

  const accountLabel =
    (username ? `@${username}` : null) ||
    user?.email?.address ||
    (solanaWalletAddress ? truncatePubkey(solanaWalletAddress) : null) ||
    (ethWalletAddress ? truncatePubkey(ethWalletAddress) : null) ||
    "Signed-in Comment Protocol account";

  return (
    <AppShell>
      <div className="mx-auto mt-10 max-w-md px-4">
        <div className="rounded border-2 border-zinc-900 bg-white p-6 text-zinc-900 shadow-[5px_5px_0_#18181b]">
          <div className="mb-4 flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-full border-2 border-zinc-900 bg-amber-300 text-lg font-black">
              💬
            </div>
            <div>
              <h1 className="text-lg font-black leading-tight">
                Comment Protocol Extension
              </h1>
              <p className="text-xs text-zinc-600">
                Sign in once to comment on any webpage
              </p>
            </div>
          </div>

          {stage === "invalid" && (
            <p className="rounded border border-amber-300 bg-amber-50 p-3 text-xs text-amber-900">
              Open this page using the <strong>Sign in</strong> button inside
              the Comment Protocol browser extension.
            </p>
          )}

          {(stage === "init" || stage === "minting") && (
            <p className="py-4 text-sm font-semibold text-zinc-700">
              {stage === "minting"
                ? "Connecting your account to the browser extension…"
                : "Preparing sign-in…"}
            </p>
          )}

          {stage === "needs_login" && (
            <div className="space-y-3">
              <p className="text-sm text-zinc-700">
                Sign in with your Email, Solana wallet (Phantom, Solflare,
                Backpack), or Ethereum wallet to link the browser extension to
                your Comment Protocol account.
              </p>
              <button
                type="button"
                onClick={() => login()}
                className="w-full cursor-pointer rounded border-2 border-zinc-900 bg-green-500 px-4 py-2.5 text-sm font-black text-white shadow-[3px_3px_0_#18181b] transition hover:bg-green-600"
              >
                Sign In to Connect Extension
              </button>
            </div>
          )}

          {stage === "confirm" && (
            <div className="space-y-3">
              <p className="text-sm text-zinc-700">
                Confirm you want to link the Comment Protocol browser extension
                to your account for commenting and voting.
              </p>
              <div className="space-y-1.5 rounded border border-zinc-300 bg-zinc-50 p-3 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-zinc-600">Account</span>
                  <span className="truncate font-bold text-zinc-900">
                    {accountLabel}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-zinc-600">
                    Extension Key
                  </span>
                  <code className="font-mono text-[11px] font-bold text-zinc-900">
                    {truncatePubkey(extPubkey)}
                  </code>
                </div>
              </div>
              <p className="text-[11px] text-zinc-500">
                Extension sessions can post and upvote comments only; they
                cannot withdraw USDC or change account settings.
              </p>
              <button
                type="button"
                onClick={() => void approveAndConnect()}
                className="w-full cursor-pointer rounded border-2 border-zinc-900 bg-green-600 px-4 py-2.5 text-sm font-black text-white shadow-[3px_3px_0_#18181b] transition hover:bg-green-700"
              >
                Approve &amp; Connect Extension
              </button>
              <div className="text-center">
                <button
                  type="button"
                  onClick={() => void handleSwitchAccount()}
                  className="cursor-pointer text-xs font-semibold text-zinc-600 underline hover:text-zinc-900"
                >
                  Switch account
                </button>
              </div>
            </div>
          )}

          {stage === "connected" && (
            <div className="space-y-3">
              <div className="rounded border-2 border-emerald-700 bg-emerald-50 p-3 text-sm font-semibold text-emerald-900">
                Connected{username ? ` as @${username}` : ""}! Returning to your
                browser extension…
              </div>
              <p className="text-xs text-zinc-600">
                This window should close automatically. If it stays open, you
                can safely close it and return to the Comment Protocol side
                panel.
              </p>
              <div className="flex items-center gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => {
                    scrubLocationHash();
                    window.close();
                  }}
                  className="cursor-pointer rounded border-2 border-zinc-900 bg-zinc-900 px-3.5 py-1.5 text-xs font-bold text-white hover:bg-zinc-800"
                >
                  Close Window
                </button>
                <button
                  type="button"
                  onClick={() => void handleSwitchAccount()}
                  className="cursor-pointer text-xs font-semibold text-zinc-600 underline hover:text-zinc-900"
                >
                  Switch account
                </button>
              </div>
            </div>
          )}

          {stage === "error" && (
            <div className="space-y-3">
              <p className="rounded border border-red-300 bg-red-50 p-3 text-xs font-semibold text-red-800">
                {errMsg ?? "Something went wrong."}
              </p>
              <button
                type="button"
                onClick={() => {
                  mintedRef.current = false;
                  setErrMsg(null);
                  setStage("confirm");
                }}
                className="w-full cursor-pointer rounded border-2 border-zinc-900 bg-green-600 px-4 py-2 text-xs font-black text-white shadow-[3px_3px_0_#18181b] hover:bg-green-700"
              >
                Try Again
              </button>
            </div>
          )}
        </div>
      </div>
    </AppShell>
  );
}
