"use client";

import { usePrivy } from "@privy-io/react-auth";
import { useEffect, useState } from "react";

export function AuthButtons() {
  const { ready, authenticated, login, logout, getAccessToken } = usePrivy();
  const appId = process.env.NEXT_PUBLIC_PRIVY_APP_ID ?? "";
  const [karma, setKarma] = useState<number | null>(null);

  useEffect(() => {
    if (!ready || !appId || !authenticated) return;
    let active = true;
    void (async () => {
      const token = await getAccessToken();
      if (!token || !active) return;
      const res = await fetch("/api/me", {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!active || !res.ok) return;
      const j = (await res.json()) as { karma: number };
      setKarma(j.karma);
    })();
    return () => {
      active = false;
    };
  }, [ready, appId, authenticated, getAccessToken]);

  if (!appId) {
    return null;
  }

  if (!ready) {
    return (
      <div className="flex gap-2">
        <span className="h-9 w-24 animate-pulse rounded bg-white/20" />
        <span className="h-9 w-24 animate-pulse rounded bg-white/20" />
      </div>
    );
  }

  if (!authenticated) {
    return (
      <div className="flex gap-2">
        <button
          type="button"
          onClick={() => login()}
          className="rounded-md bg-violet-600 px-4 py-2 text-sm font-medium text-white shadow hover:bg-violet-500"
        >
          Log in
        </button>
        <button
          type="button"
          onClick={() => login()}
          className="rounded-md bg-lime-400 px-4 py-2 text-sm font-medium text-zinc-900 shadow hover:bg-lime-300"
        >
          Connect
        </button>
      </div>
    );
  }

  return (
    <div className="flex flex-wrap items-center justify-end gap-3">
      {karma !== null ? (
        <span className="text-sm text-white/80">
          <span className="text-white/50">karma</span>{" "}
          <span className="font-semibold text-lime-300">{karma}</span>
        </span>
      ) : null}
      <button
        type="button"
        onClick={() => logout()}
        className="rounded-md border border-white/30 bg-white/10 px-4 py-2 text-sm font-medium text-white hover:bg-white/15"
      >
        Sign out
      </button>
    </div>
  );
}
