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
    <section id="add-domain" className="space-y-2">
      <h2 className="section-heading">Add a domain</h2>
      <div className="card">
        <p className="info-text">
          Register a new site namespace (e.g.{" "}
          <code className="font-mono text-xs">mysite.com</code>). You must be signed in.
        </p>
        <form
          onSubmit={onSubmit}
          className="mt-3 flex flex-col gap-2 sm:flex-row sm:items-end"
        >
          <label className="flex-1 text-xs font-bold uppercase tracking-wide text-zinc-500">
            Hostname
            <input
              value={host}
              onChange={(e) => setHost(e.target.value)}
              className="cp-input"
              placeholder="example.com"
            />
          </label>
          <button
            type="submit"
            disabled={pending || !host.trim() || !ready}
            className="cta cta-inline disabled:cursor-not-allowed disabled:opacity-50"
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
