"use client";

import { useEffect, useState } from "react";
import { useAppAuth } from "@/components/app-auth-context";

export function AuthButtons() {
  const { ready, authenticated, login, logout, getAccessToken, privyClientConfigured } =
    useAppAuth();
  const [karma, setKarma] = useState<number | null>(null);

  useEffect(() => {
    if (!ready || !privyClientConfigured || !authenticated) return;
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
  }, [ready, privyClientConfigured, authenticated, getAccessToken]);

  if (!privyClientConfigured) {
    return null;
  }

  if (!ready) {
    return (
      <div className="header-auth-dock" role="status" aria-label="Loading sign-in">
        <span className="btn-mock-auth animate-pulse bg-zinc-300" />
        <span className="btn-mock-auth animate-pulse bg-zinc-300" />
      </div>
    );
  }

  if (!authenticated) {
    return (
      <div className="header-auth-dock">
        <button
          type="button"
          className="btn-mock-auth btn-mock-auth--purple"
          aria-label="Log in"
          title="Log in"
          onClick={() => login()}
        />
        <button
          type="button"
          className="btn-mock-auth btn-mock-auth--green"
          aria-label="Connect wallet"
          title="Connect"
          onClick={() => login()}
        />
      </div>
    );
  }

  return (
    <div className="header-auth-dock">
      {karma !== null ? (
        <span className="rounded border border-white/40 bg-black/50 px-2 py-1 text-xs font-bold text-white backdrop-blur-sm">
          <span className="text-white/70">karma</span>{" "}
          <span className="text-lime-300">{karma}</span>
        </span>
      ) : null}
      <button
        type="button"
        onClick={() => logout()}
        className="rounded-md border-2 border-white/80 bg-white/95 px-3 py-1.5 text-xs font-bold text-zinc-900 shadow-sm hover:bg-white"
      >
        Sign out
      </button>
    </div>
  );
}
