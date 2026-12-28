"use client";

import { useEffect, useRef, useState } from "react";
import { usePathname } from "next/navigation";
import { useAppAuth } from "@/components/app-auth-context";
import { suggestUsernameFromPrivyUser } from "@/lib/suggest-username-from-privy";
import {
  clearUsernameModalDismissed,
  readUsernameModalDismissed,
  setUsernameModalDismissed,
} from "@/lib/username-onboarding-storage";
import { normalizeUsername } from "@/lib/username";

export function UsernameOnboardingGate() {
  const pathname = usePathname();
  const isSuppressedRoute = Boolean(
    pathname?.startsWith("/embed") ||
      pathname?.startsWith("/extension-auth") ||
      pathname?.startsWith("/humanity/callback")
  );
  const {
    ready,
    authenticated,
    user,
    getAccessToken,
    logout,
    privyClientConfigured,
  } = useAppAuth();

  const [hydrated, setHydrated] = useState(false);
  const [modalDismissed, setModalDismissed] = useState(false);
  const [dbUsername, setDbUsername] = useState<string | null | undefined>(
    undefined
  );
  const [draft, setDraft] = useState("");
  const [msg, setMsg] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const seededForOpen = useRef(false);
  const prevAuthenticated = useRef(false);

  useEffect(() => {
    setHydrated(true);
    setModalDismissed(readUsernameModalDismissed());
  }, []);

  useEffect(() => {
    if (!ready) return;
    if (!authenticated) {
      setDbUsername(undefined);
    }
    if (prevAuthenticated.current && !authenticated) {
      clearUsernameModalDismissed();
      setModalDismissed(false);
    }
    prevAuthenticated.current = authenticated;
  }, [authenticated, ready]);

  useEffect(() => {
    if (
      isSuppressedRoute ||
      !hydrated ||
      !privyClientConfigured ||
      !ready ||
      !authenticated
    ) {
      return;
    }
    let active = true;
    void (async () => {
      try {
        const token = await getAccessToken();
        if (!token || !active) return;
        const res = await fetch("/api/me", {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (!active) return;
        if (!res.ok) {
          // Keep dbUsername undefined on 5xx/429/transient errors so modal never spuriously opens.
          return;
        }
        const j = (await res.json().catch(() => null)) as {
          username?: string | null;
        } | null;
        if (!active || !j) return;
        setDbUsername(j.username ?? null);
      } catch {
        /* ignore transient network error */
      }
    })();
    return () => {
      active = false;
    };
  }, [
    isSuppressedRoute,
    hydrated,
    privyClientConfigured,
    ready,
    authenticated,
    getAccessToken,
  ]);

  useEffect(() => {
    function onUsernameUpdated() {
      void (async () => {
        try {
          const token = await getAccessToken();
          if (!token) return;
          const res = await fetch("/api/me", {
            headers: { Authorization: `Bearer ${token}` },
          });
          if (!res.ok) return;
          const j = (await res.json().catch(() => null)) as {
            username?: string | null;
          } | null;
          if (!j) return;
          setDbUsername(j.username ?? null);
        } catch {
          /* ignore transient network error */
        }
      })();
    }
    window.addEventListener("cp-username-updated", onUsernameUpdated);
    return () => window.removeEventListener("cp-username-updated", onUsernameUpdated);
  }, [getAccessToken]);

  const showModal =
    !isSuppressedRoute &&
    hydrated &&
    privyClientConfigured &&
    ready &&
    authenticated &&
    dbUsername === null &&
    !modalDismissed;

  useEffect(() => {
    if (!showModal) {
      seededForOpen.current = false;
      return;
    }
    if (seededForOpen.current) return;
    seededForOpen.current = true;
    setDraft(suggestUsernameFromPrivyUser(user));
    setMsg(null);
  }, [showModal, user]);

  if (isSuppressedRoute || !showModal) return null;

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setMsg(null);
    setPending(true);
    try {
      const token = await getAccessToken();
      if (!token) {
        setMsg("Could not read session.");
        return;
      }
      const u = normalizeUsername(draft);
      const res = await fetch("/api/me", {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ username: u }),
      });
      const j = (await res.json().catch(() => null)) as
        | { error?: string; username?: string }
        | null;
      if (!res.ok) {
        setMsg(j?.error ?? "Could not save username.");
        return;
      }
      if (j?.username) {
        setDbUsername(j.username);
        window.dispatchEvent(new Event("cp-username-updated"));
      }
    } catch {
      setMsg("Network error while saving username. Please try again.");
    } finally {
      setPending(false);
    }
  }

  function onDecideLater() {
    setUsernameModalDismissed();
    setModalDismissed(true);
  }

  return (
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center bg-black/75 p-4 backdrop-blur-[3px]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="username-onboarding-title"
    >
      <div className="w-full max-w-md rounded-xl border-2 border-zinc-200/70 bg-[#0f0f1a]/95 text-zinc-100 shadow-[0_20px_48px_rgba(0,0,0,0.6)]">
        <div className="border-b border-zinc-600/80 bg-gradient-to-r from-violet-700/80 to-sky-700/80 px-4 py-3">
          <h2 id="username-onboarding-title" className="text-sm font-bold lowercase text-white">
            choose any username to represent your comments
          </h2>
        </div>
        <div className="space-y-3 px-4 py-4">
          <form onSubmit={onSubmit} className="space-y-3">
            <input
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              maxLength={20}
              autoComplete="username"
              autoFocus
              aria-label="username"
              placeholder="username"
              className="w-full rounded-md border border-zinc-500 bg-zinc-900/70 px-3 py-2 text-[14px] lowercase text-zinc-100 focus:border-lime-400 focus:outline-none"
            />
            {msg ? (
              <p className="text-[12px] font-medium text-red-300">{msg}</p>
            ) : null}
            <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
              <button
                type="submit"
                disabled={pending || draft.trim().length < 3}
                className="rounded-md border-2 border-zinc-900 bg-lime-400 px-4 py-2 text-[12px] font-bold lowercase text-zinc-900 hover:bg-lime-300 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {pending ? "saving…" : "save & continue"}
              </button>
              <button
                type="button"
                onClick={onDecideLater}
                className="rounded-md border border-zinc-400 bg-transparent px-4 py-2 text-[12px] font-medium lowercase text-zinc-200 hover:bg-white/10"
              >
                decide later
              </button>
              <button
                type="button"
                onClick={() => logout()}
                className="text-[11px] lowercase text-zinc-400 underline sm:ml-auto"
              >
                sign out
              </button>
            </div>
          </form>
        </div>
      </div>
    </div>
  );
}
