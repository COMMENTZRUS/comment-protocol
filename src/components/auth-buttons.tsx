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
        <span className="h-9 w-24 animate-pulse rounded bg-zinc-300" />
        <span className="h-9 w-24 animate-pulse rounded bg-zinc-300" />
      </div>
    );
  }

  if (!authenticated) {
    return (
      <div className="flex flex-shrink-0 flex-wrap justify-end gap-2">
        <button
          type="button"
          onClick={() => login()}
          className="btn-auth btn-auth--outline"
        >
          Log in
        </button>
        <button
          type="button"
          onClick={() => login()}
          className="btn-auth btn-auth--lime"
        >
          Connect
        </button>
      </div>
    );
  }

  return (
    <div className="flex flex-shrink-0 flex-wrap items-center justify-end gap-3">
      {karma !== null ? (
        <span className="text-sm text-zinc-700">
          <span className="text-zinc-500">karma</span>{" "}
          <span className="font-bold text-emerald-700">{karma}</span>
        </span>
      ) : null}
      <button
        type="button"
        onClick={() => logout()}
        className="btn-auth btn-auth--outline"
      >
        Sign out
      </button>
    </div>
  );
}
