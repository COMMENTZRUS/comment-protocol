"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { useAppAuth } from "@/components/app-auth-context";
import { PrivyConfigPlaceholder } from "@/components/privy-config-placeholder";
import { getPrivyStatus, PRIVY_SERVER_SECRET_MISSING } from "@/lib/privy-status-client";

export function AddDomainForm() {
  const { ready, authenticated, login, getAccessToken, privyClientConfigured } =
    useAppAuth();
  const router = useRouter();
  const [host, setHost] = useState("");
  const [msg, setMsg] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  if (!privyClientConfigured) {
    return (
      <PrivyConfigPlaceholder
        title="Add domain requires sign-in"
        description="Privy auth is not configured, so new domains cannot be registered from the UI."
      />
    );
  }

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setMsg(null);
    if (!authenticated) {
      void login();
      return;
    }
    if (!host.trim()) {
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
        if (res.status === 401 && authenticated) {
          const st = await getPrivyStatus();
          if (st && !st.serverSecretConfigured) {
            setMsg(PRIVY_SERVER_SECRET_MISSING);
            return;
          }
        }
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
      <h2 className="section-heading add-domain-heading-compact">Start a discussion</h2>
      <div className="card add-domain-card-compact">
        <p className="info-text font-semibold text-zinc-900">
          Add a prize pool to any domain
        </p>
        <p className="info-text-secondary !mt-2 !text-zinc-600">
          Each hostname gets its own comment space and pool (e.g.{" "}
          <code className="font-mono text-xs">mysite.com</code>). Sign in, enter the site
          you want to discuss, then post on{" "}
          <code className="font-mono text-xs">/thread/&lt;hostname&gt;</code>.
        </p>
        <form
          onSubmit={onSubmit}
          className="mt-4 flex flex-col gap-2 sm:flex-row sm:items-end"
        >
          <label className="flex-1 text-xs font-bold uppercase tracking-wide text-zinc-500">
            Domain / hostname
            <input
              value={host}
              onChange={(e) => setHost(e.target.value)}
              className="cp-input"
              placeholder="example.com"
            />
          </label>
          <button
            type="submit"
            disabled={
              pending ||
              !ready ||
              (authenticated && !host.trim())
            }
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
