"use client";

import { usePrivy } from "@privy-io/react-auth";
import { useEffect, useState } from "react";

export function ProfileUsernameBanner() {
  const { ready, authenticated, getAccessToken } = usePrivy();
  const appId = process.env.NEXT_PUBLIC_PRIVY_APP_ID ?? "";
  const [phase, setPhase] = useState<"unknown" | "needs" | "done">("unknown");
  const [draft, setDraft] = useState("");
  const [msg, setMsg] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  useEffect(() => {
    if (!ready || !appId || !authenticated) {
      return;
    }
    let active = true;
    void (async () => {
      const token = await getAccessToken();
      if (!token || !active) return;
      const res = await fetch("/api/me", {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!active || !res.ok) return;
      const j = (await res.json()) as { username: string | null };
      if (!active) return;
      setPhase(j.username ? "done" : "needs");
    })();
    return () => {
      active = false;
    };
  }, [ready, appId, authenticated, getAccessToken]);

  if (!appId || !ready || !authenticated) return null;
  if (phase === "unknown" || phase === "done") return null;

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
      const res = await fetch("/api/me", {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ username: draft }),
      });
      const j = (await res.json().catch(() => null)) as
        | { error?: string; username?: string }
        | null;
      if (!res.ok) {
        setMsg(j?.error ?? "Could not save username.");
        return;
      }
      if (j?.username) setPhase("done");
      setDraft("");
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="border border-white/80 bg-white px-4 py-3 text-zinc-900 shadow-[4px_4px_0_0_rgba(255,255,255,0.12)]">
      <h2 className="text-sm font-bold uppercase tracking-wide text-zinc-800">
        Choose your username
      </h2>
      <p className="mt-1 text-sm text-zinc-700">
        Pick a public name for threads (3–20 characters: letters, numbers, _ or -).
      </p>
      <form
        onSubmit={onSubmit}
        className="mt-3 flex flex-col gap-2 sm:flex-row sm:items-end"
      >
        <label className="flex-1 text-xs font-medium uppercase tracking-wide text-zinc-500">
          Username
          <input
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            maxLength={20}
            autoComplete="username"
            className="mt-1 w-full rounded border border-zinc-300 bg-white px-3 py-2 text-sm text-zinc-900 focus:border-violet-500 focus:outline-none"
            placeholder="comment-hero"
          />
        </label>
        <button
          type="submit"
          disabled={pending || draft.trim().length < 3}
          className="rounded-md bg-lime-400 px-4 py-2 text-sm font-medium text-zinc-900 shadow hover:bg-lime-300 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {pending ? "Saving…" : "Save"}
        </button>
      </form>
      {msg ? <p className="mt-2 text-sm text-red-600">{msg}</p> : null}
    </div>
  );
}
