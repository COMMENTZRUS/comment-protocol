"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { AppShell } from "@/components/app-shell";
import { SiteHeader } from "@/components/site-header";
import { useAppAuth } from "@/components/app-auth-context";

type Badge = {
  key: string;
  label: string;
  emoji: string;
};

type MeResponse = {
  id: string;
  username: string | null;
  karma: number;
  badges: Badge[];
};

export default function ProfilePage() {
  const { ready, authenticated, getAccessToken, privyClientConfigured } = useAppAuth();
  const [me, setMe] = useState<MeResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!ready || !privyClientConfigured || !authenticated) return;
    let active = true;
    void (async () => {
      try {
        const token = await getAccessToken();
        if (!token || !active) return;
        const res = await fetch("/api/me", {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (!active) return;
        if (!res.ok) {
          setError("Could not load profile.");
          return;
        }
        const data = (await res.json()) as MeResponse;
        setMe(data);
      } catch {
        if (active) setError("Could not load profile.");
      }
    })();
    return () => {
      active = false;
    };
  }, [ready, privyClientConfigured, authenticated, getAccessToken]);

  return (
    <AppShell wide>
      <SiteHeader />

      <section className="card space-y-4">
        <h2 className="section-heading">Your Profile</h2>

        {!ready || !privyClientConfigured ? (
          <p className="info-text">Authentication is not configured.</p>
        ) : !authenticated ? (
          <p className="info-text">Sign in to view your profile.</p>
        ) : error ? (
          <p className="text-sm text-red-600">{error}</p>
        ) : !me ? (
          <p className="info-text">Loading profile...</p>
        ) : (
          <div className="space-y-4">
            <div>
              <p className="text-xs uppercase tracking-wide text-zinc-500">Username</p>
              <p className="text-xl font-bold text-zinc-900">
                {me.username || "No username yet"}
              </p>
              {me.username ? (
                <p className="mt-2 text-sm">
                  <Link
                    href={`/user/${encodeURIComponent(me.username)}`}
                    className="font-semibold text-blue-700 underline hover:text-blue-900"
                  >
                    View public comment history
                  </Link>{" "}
                  <span className="text-zinc-500">(like Hacker News)</span>
                </p>
              ) : null}
            </div>

            <div>
              <p className="text-xs uppercase tracking-wide text-zinc-500">Karma</p>
              <p className="text-lg font-semibold text-zinc-900">{me.karma}</p>
            </div>

            <div>
              <p className="text-xs uppercase tracking-wide text-zinc-500">
                Earned Badges
              </p>
              {me.badges.length === 0 ? (
                <p className="info-text mt-1">No badges earned yet.</p>
              ) : (
                <div className="mt-2 flex flex-wrap gap-2">
                  {me.badges.map((badge) => (
                    <span
                      key={badge.key}
                      title={badge.label}
                      className="inline-flex items-center gap-1 rounded-full border border-zinc-300 bg-white px-2 py-1 text-xs text-zinc-800"
                    >
                      <span>{badge.emoji}</span>
                      <span>{badge.label}</span>
                    </span>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}
      </section>
    </AppShell>
  );
}

