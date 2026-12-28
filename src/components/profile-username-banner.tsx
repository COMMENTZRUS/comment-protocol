"use client";

import { useEffect, useRef, useState } from "react";
import { useAppAuth } from "@/components/app-auth-context";
import { readUsernameModalDismissed } from "@/lib/username-onboarding-storage";
import { normalizeUsername } from "@/lib/username";

export function ProfileUsernameBanner() {
  const { ready, authenticated, getAccessToken, privyClientConfigured } =
    useAppAuth();
  const [hydrated, setHydrated] = useState(false);
  const [phase, setPhase] = useState<"unknown" | "needs" | "done">("unknown");
  const [draft, setDraft] = useState("");
  const [msg, setMsg] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const submittingRef = useRef(false);

  useEffect(() => {
    setHydrated(true);
  }, []);

  useEffect(() => {
    if (!ready || !privyClientConfigured) {
      return;
    }
    if (!authenticated) {
      setPhase("unknown");
      setDraft("");
      setMsg(null);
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
        if (!active || !res.ok) return;
        const j = (await res.json().catch(() => null)) as {
          username?: string | null;
        } | null;
        if (!active || !j) return;
        setPhase(j.username ? "done" : "needs");
      } catch {
        /* ignore transient fetch failure */
      }
    })();
    return () => {
      active = false;
    };
  }, [ready, privyClientConfigured, authenticated, getAccessToken]);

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
          setPhase(j.username ? "done" : "needs");
        } catch {
          /* ignore transient fetch failure */
        }
      })();
    }
    window.addEventListener("cp-username-updated", onUsernameUpdated);
    return () => window.removeEventListener("cp-username-updated", onUsernameUpdated);
  }, [getAccessToken]);

  if (!privyClientConfigured || !ready || !authenticated) return null;
  if (!hydrated) return null;
  /* First-run onboarding uses `UsernameOnboardingGate`; banner only after "Decide later". */
  if (!readUsernameModalDismissed()) return null;
  if (phase === "unknown" || phase === "done") return null;

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (submittingRef.current) return;
    setMsg(null);
    submittingRef.current = true;
    setPending(true);
    try {
      const token = await getAccessToken();
      if (!token) {
        setMsg("Could not read session.");
        return;
      }
      const normalized = normalizeUsername(draft);
      const res = await fetch("/api/me", {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ username: normalized }),
      });
      const j = (await res.json().catch(() => null)) as
        | { error?: string; username?: string }
        | null;
      if (!res.ok) {
        setMsg(j?.error ?? "Could not save username.");
        return;
      }
      if (j?.username) {
        setPhase("done");
        window.dispatchEvent(new Event("cp-username-updated"));
      }
      setDraft("");
    } catch {
      setMsg("Network error while saving username. Please try again.");
    } finally {
      submittingRef.current = false;
      setPending(false);
    }
  }

  return (
    <div className="card card--info w-full max-w-[28rem]">
      <h2 className="info-heading text-base">Choose your username</h2>
      <p className="info-text">
        Pick a public name for threads (3–20 characters: letters, numbers, _ or -).
      </p>
      <form
        onSubmit={onSubmit}
        className="flex flex-col gap-2 sm:flex-row sm:items-end"
      >
        <label className="flex-1 text-xs font-bold uppercase tracking-wide text-zinc-500">
          Username
          <input
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            maxLength={20}
            autoComplete="username"
            className="cp-input"
            placeholder="comment-hero"
          />
        </label>
        <button
          type="submit"
          disabled={pending || draft.trim().length < 3}
          className="cta cta-inline disabled:cursor-not-allowed disabled:opacity-50"
        >
          {pending ? "Saving…" : "Save"}
        </button>
      </form>
      {msg ? <p className="text-sm text-red-600">{msg}</p> : null}
    </div>
  );
}
