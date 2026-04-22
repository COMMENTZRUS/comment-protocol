"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import Link from "next/link";
import type { ThreadContext } from "@/lib/comment-navigation";
import { threadBaseUrl } from "@/lib/comment-navigation";
import { useAppAuth } from "@/components/app-auth-context";
import { PrivyConfigPlaceholder } from "@/components/privy-config-placeholder";
import { getPrivyStatus, PRIVY_SERVER_SECRET_MISSING } from "@/lib/privy-status-client";

export function CommentForm({
  context,
  parentId,
  visualStyle = "galaxy",
}: {
  context: ThreadContext;
  parentId: string | null;
  visualStyle?: "galaxy" | "hn";
}) {
  const { ready, authenticated, login, getAccessToken, privyClientConfigured } =
    useAppAuth();
  const router = useRouter();
  const [body, setBody] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const base = threadBaseUrl(context);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    const text = body.trim();
    if (!text) return;
    setPending(true);
    try {
      const token = await getAccessToken();
      let res: Response;
      if (context.mode === "domain") {
        const qs = new URLSearchParams();
        if (context.pageUrl) qs.set("pageUrl", context.pageUrl);
        const endpoint = `/api/domains/${encodeURIComponent(context.hostname)}/comments${
          qs.toString() ? `?${qs.toString()}` : ""
        }`;
        res = await fetch(
          endpoint,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              ...(token ? { Authorization: `Bearer ${token}` } : {}),
            },
            body: JSON.stringify({
              body: text,
              ...(context.pageUrl ? { pageUrl: context.pageUrl } : {}),
              ...(parentId ? { parentId } : {}),
            }),
          }
        );
      } else if (context.mode === "place") {
        res = await fetch("/api/places/comments", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify({
            lat: context.lat,
            lng: context.lng,
            label: context.label,
            body: text,
            ...(parentId ? { parentId } : {}),
          }),
        });
      } else if (context.mode === "podcast") {
        res = await fetch("/api/podcasts/comments", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify({
            podcastId: context.podcastId,
            body: text,
            ...(parentId ? { parentId } : {}),
          }),
        });
      } else if (context.mode === "star") {
        res = await fetch("/api/stars/comments", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify({
            oid: context.simbadOid,
            body: text,
            ...(parentId ? { parentId } : {}),
          }),
        });
      } else if (context.mode === "kalshi") {
        res = await fetch("/api/markets/kalshi/comments", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify({
            ticker: context.ticker,
            body: text,
            ...(parentId ? { parentId } : {}),
          }),
        });
      } else {
        res = await fetch("/api/txs/comments", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify({
            chainId: context.chainId,
            hash: context.txHash,
            body: text,
            ...(parentId ? { parentId } : {}),
          }),
        });
      }
      if (res.status === 401) {
        if (authenticated) {
          const st = await getPrivyStatus();
          if (st && !st.serverSecretConfigured) {
            setError(PRIVY_SERVER_SECRET_MISSING);
            return;
          }
        }
        setError("Session expired or not signed in. Try logging in again.");
        return;
      }
      if (!res.ok) {
        const j = (await res.json().catch(() => null)) as { error?: string } | null;
        setError(j?.error ?? "Could not post comment.");
        return;
      }
      setBody("");
      router.push(base);
      router.refresh();
    } finally {
      setPending(false);
    }
  }

  if (!privyClientConfigured) {
    return (
      <PrivyConfigPlaceholder
        title="Comments require sign-in"
        description="Configure Privy to post comments on this thread."
        visualStyle={visualStyle === "hn" ? "hn" : "default"}
      />
    );
  }

  const shell =
    visualStyle === "hn"
      ? "space-y-2 rounded-md border border-white/25 bg-black/30 p-3 text-zinc-100"
      : "space-y-2 rounded border border-white/20 bg-black/40 p-4";

  const labelCls =
    visualStyle === "hn"
      ? "text-[11px] font-medium uppercase tracking-wide text-zinc-400"
      : "text-xs font-medium uppercase tracking-wide text-white/50";

  const inputCls =
    visualStyle === "hn"
      ? "w-full resize-y rounded-md border border-white/20 bg-black/40 px-2 py-1.5 text-[12px] text-zinc-100 placeholder:text-zinc-400 focus:border-violet-400 focus:outline-none"
      : "w-full resize-y rounded border border-white/20 bg-zinc-950/80 px-3 py-2 text-sm text-white placeholder:text-white/30 focus:border-violet-500 focus:outline-none";

  const btnCls =
    visualStyle === "hn"
      ? "rounded border border-[#ff6600] bg-[#ff6600] px-3 py-1.5 text-[12px] font-medium text-white hover:bg-[#e65c00] disabled:cursor-not-allowed disabled:opacity-50"
      : "rounded-md bg-violet-600 px-4 py-2 text-sm font-medium text-white hover:bg-violet-500 disabled:cursor-not-allowed disabled:opacity-50";

  const guestCls =
    visualStyle === "hn"
      ? "rounded-md border border-white/25 bg-black/30 px-3 py-2 text-[12px] text-zinc-100"
      : "rounded border border-white/20 bg-black/40 px-4 py-3 text-sm text-white/80";

  if (!ready) {
    return (
      <div
        className={
          visualStyle === "hn"
            ? "h-24 animate-pulse rounded-md border border-white/20 bg-black/30"
            : "h-24 animate-pulse rounded border border-white/10 bg-white/5"
        }
      />
    );
  }

  if (!authenticated) {
    return (
      <div className={guestCls}>
        <button
          type="button"
          onClick={() => login()}
          className={
            visualStyle === "hn"
              ? "font-medium text-violet-300 underline hover:text-violet-200"
              : "font-medium text-violet-300 underline hover:text-violet-200"
          }
        >
          Log in
        </button>{" "}
        {context.mode === "domain"
          ? "to comment on this domain thread."
          : context.mode === "place"
            ? "to comment on this place."
            : context.mode === "podcast"
              ? "to comment on this podcast."
            : context.mode === "star"
              ? "to comment on this star."
              : context.mode === "kalshi"
                ? "to comment on this market."
                : "to comment on this transaction."}
      </div>
    );
  }

  return (
    <form onSubmit={onSubmit} className={shell}>
      {parentId ? (
        <div
          className={
            visualStyle === "hn"
              ? "flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#828282]"
              : "flex flex-wrap items-center justify-between gap-2 text-xs text-violet-200"
          }
        >
          <span>Replying to a thread</span>
          <Link
            href={base}
            className={
              visualStyle === "hn"
                ? "text-[#ff6600] underline"
                : "text-white/70 underline hover:text-white"
            }
          >
            Cancel reply
          </Link>
        </div>
      ) : null}
      <label className={`block ${labelCls}`}>Your comment</label>
      <textarea
        value={body}
        onChange={(e) => setBody(e.target.value)}
        rows={4}
        maxLength={8000}
        className={inputCls}
        placeholder={
          context.mode === "domain"
            ? "Share context, questions, or signal for this domain…"
            : context.mode === "place"
              ? "Notes about this address or what’s happening here…"
              : context.mode === "podcast"
                ? "Drop a take, timestamp, quote, or follow-up source…"
              : context.mode === "star"
                ? "Observations, facts, or discussion about this SIMBAD object…"
                : context.mode === "kalshi"
                  ? "Odds, thesis, resolution takes — discussion only, not financial advice…"
                  : "Transfer context, protocol notes, or mempool gossip — not financial advice…"
        }
      />
      {error ? (
        <p
          className={
            visualStyle === "hn" ? "text-[12px] text-red-700" : "text-sm text-red-300"
          }
        >
          {error}
        </p>
      ) : null}
      <button type="submit" disabled={pending || !body.trim()} className={btnCls}>
        {pending ? "Posting…" : "Post comment"}
      </button>
    </form>
  );
}
