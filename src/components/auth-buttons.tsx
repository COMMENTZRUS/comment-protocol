"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { useAppAuth } from "@/components/app-auth-context";

type MeSummary = {
  username: string | null;
  karma: number;
};

export function AuthButtons() {
  const { ready, authenticated, login, logout, getAccessToken, privyClientConfigured } =
    useAppAuth();
  const [me, setMe] = useState<MeSummary | null>(null);

  const loadMe = useCallback(async (isActive: () => boolean) => {
    try {
      const token = await getAccessToken();
      if (!token || !isActive()) return;
      const res = await fetch("/api/me", {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!isActive() || !res.ok) return;
      const j = (await res.json().catch(() => null)) as {
        karma?: number;
        username?: string | null;
      } | null;
      if (!isActive() || !j) return;
      setMe({
        karma: typeof j.karma === "number" ? j.karma : 0,
        username: j.username ?? null,
      });
    } catch {
      /* non-fatal header summary fetch failure */
    }
  }, [getAccessToken]);

  useEffect(() => {
    if (!ready || !privyClientConfigured) return;
    if (!authenticated) {
      setMe(null);
      return;
    }
    let active = true;
    void loadMe(() => active);

    const onUsernameUpdated = () => {
      void loadMe(() => active);
    };
    window.addEventListener("cp-username-updated", onUsernameUpdated);
    return () => {
      active = false;
      window.removeEventListener("cp-username-updated", onUsernameUpdated);
    };
  }, [ready, privyClientConfigured, authenticated, loadMe]);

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
        <Link
          href="/download"
          className="btn-mock-auth btn-mock-auth--purple inline-flex items-center justify-center no-underline"
          aria-label="download"
          title="download"
        >
          download
        </Link>
        <button
          type="button"
          className="btn-mock-auth btn-mock-auth--green"
          aria-label="login / sign up"
          title="login / sign up"
          onClick={() => login()}
        >
          login / sign up
        </button>
      </div>
    );
  }

  return (
    <div className="header-auth-dock">
      {me ? (
        <span className="rounded border border-white/40 bg-black/50 px-2 py-1 text-xs font-bold text-white backdrop-blur-sm">
          <span className="text-white/70">karma</span>{" "}
          <span className="text-lime-300">{me.karma}</span>
        </span>
      ) : null}
      <Link
        href="/profile"
        className="rounded border border-white/40 bg-black/50 px-2 py-1 text-xs font-bold text-white backdrop-blur-sm hover:bg-black/65"
      >
        👤 {me?.username || "profile"}
      </Link>
      <button
        type="button"
        onClick={() => {
          setMe(null);
          void logout();
        }}
        className="rounded-md border-2 border-white/80 bg-white/95 px-3 py-1.5 text-xs font-bold text-zinc-900 shadow-sm hover:bg-white"
      >
        Sign out
      </button>
    </div>
  );
}
