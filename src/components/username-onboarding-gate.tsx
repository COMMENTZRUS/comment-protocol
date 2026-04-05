"use client";

import { useEffect, useRef, useState } from "react";
import { useAppAuth } from "@/components/app-auth-context";
import { suggestUsernameFromPrivyUser } from "@/lib/suggest-username-from-privy";
import {
  clearUsernameModalDismissed,
  readUsernameModalDismissed,
  setUsernameModalDismissed,
} from "@/lib/username-onboarding-storage";
import { normalizeUsername } from "@/lib/username";

export function UsernameOnboardingGate() {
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
    if (!hydrated || !privyClientConfigured || !ready || !authenticated) {
      return;
    }
    let active = true;
    void (async () => {
      const token = await getAccessToken();
      if (!token || !active) return;
      const res = await fetch("/api/me", {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!active) return;
      if (!res.ok) {
        setDbUsername(null);
        return;
      }
      const j = (await res.json()) as { username: string | null };
      if (!active) return;
      setDbUsername(j.username ?? null);
    })();
    return () => {
      active = false;
    };
  }, [hydrated, privyClientConfigured, ready, authenticated, getAccessToken]);

  useEffect(() => {
    function onUsernameUpdated() {
      void (async () => {
        const token = await getAccessToken();
        if (!token) return;
        const res = await fetch("/api/me", {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (!res.ok) return;
        const j = (await res.json()) as { username: string | null };
        setDbUsername(j.username ?? null);
      })();
    }
    window.addEventListener("cp-username-updated", onUsernameUpdated);
    return () => window.removeEventListener("cp-username-updated", onUsernameUpdated);
  }, [getAccessToken]);

  const showModal =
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

  if (!showModal) return null;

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
      className="fixed inset-0 z-[100] flex items-center justify-center bg-black/75 p-4 backdrop-blur-[2px]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="username-onboarding-title"
    >
      <div className="w-full max-w-md border-2 border-zinc-900 bg-[#f6f6ef] shadow-[6px_6px_0_0_rgba(0,0,0,0.2)]">
        <div className="border-b-2 border-zinc-900 bg-[#ff6600] px-4 py-2">
          <h2
            id="username-onboarding-title"
            className="text-sm font-bold text-white"
          >
            Choose your username
          </h2>
        </div>
        <div className="space-y-3 px-4 py-4">
          <p className="text-[13px] leading-snug text-zinc-800">
            This is the name shown on comments (Hacker News style). We filled in a
            suggestion from your Privy account — edit it or pick something else
            (3–20 characters: letters, numbers, <span className="font-mono">_</span>{" "}
            or <span className="font-mono">-</span>).
          </p>
          <form onSubmit={onSubmit} className="space-y-3">
            <label className="block text-[11px] font-bold uppercase tracking-wide text-[#828282]">
              Username
              <input
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                maxLength={20}
                autoComplete="username"
                autoFocus
                className="mt-1 w-full border border-[#ccc] bg-white px-2 py-2 text-[13px] text-black focus:border-[#ff6600] focus:outline-none"
              />
            </label>
            {msg ? (
              <p className="text-[12px] font-medium text-red-700">{msg}</p>
            ) : null}
            <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
              <button
                type="submit"
                disabled={pending || draft.trim().length < 3}
                className="rounded border border-[#ff6600] bg-[#ff6600] px-4 py-2 text-[12px] font-bold text-white hover:bg-[#e65c00] disabled:cursor-not-allowed disabled:opacity-50"
              >
                {pending ? "Saving…" : "Save & continue"}
              </button>
              <button
                type="button"
                onClick={onDecideLater}
                className="rounded border border-[#828282] bg-transparent px-4 py-2 text-[12px] font-medium text-zinc-800 hover:bg-black/5"
              >
                Decide later
              </button>
              <button
                type="button"
                onClick={() => logout()}
                className="text-[11px] text-[#828282] underline sm:ml-auto"
              >
                Sign out
              </button>
            </div>
          </form>
        </div>
      </div>
    </div>
  );
}
