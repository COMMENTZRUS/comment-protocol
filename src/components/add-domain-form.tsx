"use client";

import { usePrivy } from "@privy-io/react-auth";
import { useRouter } from "next/navigation";
import { useState } from "react";

export function AddDomainForm() {
  const { ready, authenticated, login, getAccessToken } = usePrivy();
  const router = useRouter();
  const appId = process.env.NEXT_PUBLIC_PRIVY_APP_ID ?? "";
  const [host, setHost] = useState("");
  const [msg, setMsg] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  if (!appId) return null;

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setMsg(null);
    if (!authenticated) {
      login();
      return;
    }
    setPending(true);
    try {
      const token = await getAccessToken();
      if (!token) {
        setMsg("Could not read session.");
        return;
      }
      const res = await fetch("/api/domains", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ hostname: host }),
      });
      const j = (await res.json().catch(() => null)) as { error?: string; hostname?: string } | null;
      if (!res.ok) {
        setMsg(j?.error ?? "Could not add domain.");
        return;
      }
      setHost("");
      router.refresh();
    } finally {
      setPending(false);
    }
  }

  return (
    <section className="space-y-2">
      <h2 className="text-xs font-semibold uppercase tracking-wider text-white/60">
        Add a domain
      </h2>
      <div className="border border-white/80 bg-white px-4 py-3 text-zinc-900 shadow-[4px_4px_0_0_rgba(255,255,255,0.12)]">
        <p className="text-sm text-zinc-700">
          Register a new site namespace (e.g. <code className="font-mono text-xs">mysite.com</code>
          ). You must be signed in.
        </p>
        <form
          onSubmit={onSubmit}
          className="mt-3 flex flex-col gap-2 sm:flex-row sm:items-end"
        >
          <label className="flex-1 text-xs font-medium uppercase tracking-wide text-zinc-500">
            Hostname
            <input
              value={host}
              onChange={(e) => setHost(e.target.value)}
              className="mt-1 w-full rounded border border-zinc-300 bg-white px-3 py-2 text-sm text-zinc-900 focus:border-violet-500 focus:outline-none"
              placeholder="example.com"
            />
          </label>
          <button
            type="submit"
            disabled={pending || !host.trim() || !ready}
            className="rounded-md bg-violet-600 px-4 py-2 text-sm font-medium text-white shadow hover:bg-violet-500 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {!authenticated
              ? "Log in to add"
              : pending
                ? "Adding…"
                : "Add domain"}
          </button>
        </form>
        {msg ? <p className="mt-2 text-sm text-red-600">{msg}</p> : null}
      </div>
    </section>
  );
}
