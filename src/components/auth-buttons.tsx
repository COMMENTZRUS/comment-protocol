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
      <div className="flex gap-2">
        <span className="btn-mock-auth animate-pulse bg-zinc-300" />
        <span className="btn-mock-auth animate-pulse bg-zinc-300" />
      </div>
    );
  }

  if (!authenticated) {
    return (
      <div className="flex flex-shrink-0 gap-2">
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
    <div className="flex flex-shrink-0 flex-wrap items-center justify-end gap-2">
      {karma !== null ? (
        <span className="mr-1 text-xs font-bold text-zinc-700">
          <span className="text-zinc-500">karma</span>{" "}
          <span className="text-green-600">{karma}</span>
        </span>
      ) : null}
      <button
        type="button"
        onClick={() => logout()}
        className="rounded-md border-2 border-zinc-900 bg-white px-3 py-1.5 text-xs font-bold text-zinc-900 hover:bg-zinc-100"
      >
        Sign out
      </button>
    </div>
  );
}
