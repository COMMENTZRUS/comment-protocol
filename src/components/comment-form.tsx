"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import type { ThreadContext } from "@/lib/comment-navigation";
import { threadBaseUrl } from "@/lib/comment-navigation";
import { useAppAuth } from "@/components/app-auth-context";
import { PrivyConfigPlaceholder } from "@/components/privy-config-placeholder";
import { getPrivyStatus, PRIVY_SERVER_SECRET_MISSING } from "@/lib/privy-status-client";
import {
  HUMANITY_STATUS_UPDATED_EVENT,
  type HumanityStatusPayload,
} from "@/components/humanity-verify-widget";

export function CommentForm({
  context,
  parentId,
  visualStyle = "galaxy",
  embedMode,
  embedTheme,
  embedId,
}: {
  context: ThreadContext;
  parentId: string | null;
  visualStyle?: "galaxy" | "hn";
  embedMode?: boolean;
  embedTheme?: "light" | "dark";
  embedId?: string;
}) {
  const { ready, authenticated, login, getAccessToken, privyClientConfigured } =
    useAppAuth();
  const router = useRouter();
  const [body, setBody] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [humanityStatus, setHumanityStatus] =
    useState<HumanityStatusPayload | null>(null);
  const [pohBannerDismissed, setPohBannerDismissed] = useState(false);
  const submittingRef = useRef(false);

  useEffect(() => {
    if (!ready) {
      return;
    }
    if (!authenticated) {
      setHumanityStatus(null);
      return;
    }

    const controller = new AbortController();
    void (async () => {
      try {
        const token = await getAccessToken();
        if (!token || controller.signal.aborted) return;
        const res = await fetch("/api/v1/humanity/status", {
          method: "GET",
          headers: { Authorization: `Bearer ${token}` },
          cache: "no-store",
          signal: controller.signal,
        });
        if (!res.ok || controller.signal.aborted) return;
        const data = (await res.json()) as HumanityStatusPayload;
        if (!controller.signal.aborted) {
          setHumanityStatus(data);
        }
      } catch {
        /* ignore transient fetch failure in comment form */
      }
    })();

    const onUpdate = (ev: Event) => {
      const next = (ev as CustomEvent<HumanityStatusPayload>).detail;
      if (next && typeof next.verified === "boolean") {
        setHumanityStatus(next);
      }
    };
    window.addEventListener(HUMANITY_STATUS_UPDATED_EVENT, onUpdate);

    return () => {
      controller.abort();
      window.removeEventListener(HUMANITY_STATUS_UPDATED_EVENT, onUpdate);
    };
  }, [ready, authenticated, getAccessToken]);

  const base = threadBaseUrl(
    context,
    embedMode ? { embedMode, embedTheme, embedId } : undefined
  );
  const isDarkHn = visualStyle === "hn" && embedTheme === "dark";

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (submittingRef.current) return;
    setError(null);
    const text = body.trim();
    if (!text) return;
    submittingRef.current = true;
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
            setError(
              process.env.NODE_ENV !== "production"
                ? PRIVY_SERVER_SECRET_MISSING
                : "Authentication is temporarily unavailable. Please try again shortly."
            );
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
      setHumanityStatus((prev) => {
        if (!prev) return prev;
        const nextCount = prev.commentCount + 1;
        const threshold = prev.threshold || 100;
        return {
          ...prev,
          commentCount: nextCount,
          remainingFreeComments: Math.max(0, threshold - nextCount),
          required: prev.required || (!prev.verified && nextCount >= threshold),
        };
      });
      router.push(base);
      router.refresh();
    } catch {
      setError("Network error while posting comment. Please check your connection and try again.");
    } finally {
      submittingRef.current = false;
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
      ? isDarkHn
        ? "space-y-2 rounded border border-zinc-700 bg-zinc-900 p-3 text-zinc-100"
        : "space-y-2 rounded border border-zinc-300 bg-[#f6f6ef] p-3 text-zinc-900"
      : "space-y-2 rounded border border-white/20 bg-black/40 p-4";

  const labelCls =
    visualStyle === "hn"
      ? isDarkHn
        ? "text-[11px] font-bold uppercase tracking-wide text-zinc-400"
        : "text-[11px] font-bold uppercase tracking-wide text-zinc-600"
      : "text-xs font-medium uppercase tracking-wide text-white/50";

  const inputCls =
    visualStyle === "hn"
      ? isDarkHn
        ? "w-full resize-y rounded border border-zinc-700 bg-zinc-950 px-2.5 py-2 text-sm text-zinc-100 placeholder:text-zinc-500 focus:border-zinc-400 focus:outline-none"
        : "w-full resize-y rounded border border-zinc-300 bg-white px-2.5 py-2 text-sm text-zinc-900 placeholder:text-zinc-400 focus:border-zinc-900 focus:outline-none"
      : "w-full resize-y rounded border border-white/20 bg-zinc-950/80 px-3 py-2 text-sm text-white placeholder:text-white/30 focus:border-violet-500 focus:outline-none";

  const btnCls =
    visualStyle === "hn"
      ? isDarkHn
        ? "cursor-pointer rounded border-2 border-zinc-500 bg-zinc-100 px-3.5 py-1.5 text-xs font-bold text-zinc-900 hover:bg-white disabled:cursor-not-allowed disabled:opacity-50"
        : "cursor-pointer rounded border-2 border-zinc-900 bg-zinc-900 px-3.5 py-1.5 text-xs font-bold text-white hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-50"
      : "rounded-md bg-violet-600 px-4 py-2 text-sm font-medium text-white hover:bg-violet-500 disabled:cursor-not-allowed disabled:opacity-50";

  const guestCls =
    visualStyle === "hn"
      ? isDarkHn
        ? "rounded border border-zinc-700 bg-zinc-900 px-3 py-2.5 text-xs text-zinc-200"
        : "rounded border border-zinc-300 bg-[#f6f6ef] px-3 py-2.5 text-xs text-zinc-800"
      : "rounded border border-white/20 bg-black/40 px-4 py-3 text-sm text-white/80";

  if (!ready) {
    return (
      <div
        className={
          visualStyle === "hn"
            ? isDarkHn
              ? "h-24 animate-pulse rounded border border-zinc-700 bg-zinc-900"
              : "h-24 animate-pulse rounded border border-zinc-300 bg-[#f6f6ef]"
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
              ? isDarkHn
                ? "cursor-pointer font-bold text-sky-400 underline hover:text-sky-300"
                : "cursor-pointer font-bold text-blue-700 underline hover:text-blue-900"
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

  const activeHumanityStatus = authenticated ? humanityStatus : null;
  const pohThreshold = activeHumanityStatus?.threshold || 100;
  const pohRequiresVerification = Boolean(
    activeHumanityStatus &&
      !activeHumanityStatus.verified &&
      (activeHumanityStatus.required ||
        activeHumanityStatus.requiresVerification ||
        activeHumanityStatus.commentCount >= pohThreshold)
  );
  const pohApproachingLimit = Boolean(
    activeHumanityStatus &&
      !activeHumanityStatus.verified &&
      activeHumanityStatus.commentCount >= Math.max(0, pohThreshold - 15)
  );
  const showPohBanner =
    !pohBannerDismissed && (pohRequiresVerification || pohApproachingLimit);

  const pohBannerCls =
    visualStyle === "hn"
      ? isDarkHn
        ? "flex items-start justify-between gap-2 rounded border border-amber-500/50 bg-amber-950/60 px-2.5 py-2 text-[11px] text-amber-100"
        : "flex items-start justify-between gap-2 rounded border border-amber-400 bg-amber-50 px-2.5 py-2 text-[11px] text-amber-950"
      : "flex items-start justify-between gap-2 rounded border border-amber-400/40 bg-amber-950/50 px-3 py-2 text-xs text-amber-100";

  return (
    <form onSubmit={onSubmit} className={shell}>
      {showPohBanner && activeHumanityStatus ? (
        <div className={pohBannerCls} role="status">
          <div className="leading-snug">
            <strong className="font-bold">
              {pohRequiresVerification
                ? "🖐️ Proof of Humanity needed for Prize Pool payouts: "
                : `🖐️ ${activeHumanityStatus.commentCount}/${pohThreshold} comments — `}
            </strong>
            {pohRequiresVerification ? (
              <span>
                You&apos;ve posted {activeHumanityStatus.commentCount} comments (past{" "}
                {pohThreshold}). Keep commenting, and verify with Humanity
                Protocol or Gitcoin Passport to stay eligible for daily USDC
                Prize Pools.{" "}
              </span>
            ) : (
              <span>
                {activeHumanityStatus.remainingFreeComments} left before Proof of
                Humanity is required for daily USDC Prize Pool payouts.{" "}
              </span>
            )}
            {embedMode ? (
              <a
                href="https://www.commentprotocol.com/humanity"
                target="_blank"
                rel="noopener noreferrer"
                className={
                  isDarkHn || visualStyle !== "hn"
                    ? "font-bold text-amber-300 underline hover:text-amber-200"
                    : "font-bold text-blue-700 underline hover:text-blue-900"
                }
              >
                Verify now ↗
              </a>
            ) : (
              <Link
                href="/humanity"
                className={
                  isDarkHn || visualStyle !== "hn"
                    ? "font-bold text-amber-300 underline hover:text-amber-200"
                    : "font-bold text-blue-700 underline hover:text-blue-900"
                }
              >
                Verify now →
              </Link>
            )}
          </div>
          <button
            type="button"
            onClick={() => setPohBannerDismissed(true)}
            aria-label="Dismiss Proof of Humanity reminder"
            title="Dismiss"
            className="shrink-0 cursor-pointer px-1 text-xs font-bold opacity-70 hover:opacity-100"
          >
            ✕
          </button>
        </div>
      ) : null}
      {parentId ? (
        <div
          className={
            visualStyle === "hn"
              ? isDarkHn
                ? "flex flex-wrap items-center justify-between gap-2 text-[11px] text-zinc-400"
                : "flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#828282]"
              : "flex flex-wrap items-center justify-between gap-2 text-xs text-violet-200"
          }
        >
          <span>Replying to a thread</span>
          <Link
            href={base}
            className={
              visualStyle === "hn"
                ? isDarkHn
                  ? "text-amber-300 underline hover:text-amber-200"
                  : "text-[#ff6600] underline"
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
            visualStyle === "hn"
              ? isDarkHn
                ? "text-[12px] text-red-400"
                : "text-[12px] text-red-700"
              : "text-sm text-red-300"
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
