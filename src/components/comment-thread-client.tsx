"use client";

import Link from "next/link";
import { useAppAuth } from "@/components/app-auth-context";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { CommentNode } from "@/lib/comments";
import type { ThreadContext } from "@/lib/comment-navigation";
import { commentVotesUrl, threadBaseUrl, threadReplyUrl } from "@/lib/comment-navigation";
import { formatShortRelative } from "@/lib/relative-time";
import { CommentTipButton } from "@/components/comment-tip-button";
import {
  CommenterBadgesInline,
  type CommentAuthorBadgeFields,
} from "@/components/commenter-badges-inline";
import {
  clearWebDelegatedSession,
  getOrCreateWebDelegatedSession,
  signWebVotePayload,
} from "@/lib/web-session-key";

const emptySubscribe = () => () => {};

function isSafeHttpUrl(raw?: string | null): raw is string {
  if (!raw) return false;
  try {
    const u = new URL(raw);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

function CommentAuthorLink({
  node,
  visualStyle,
  embedMode,
  isDarkHn,
}: {
  node: CommentNode;
  visualStyle: "galaxy" | "hn";
  embedMode?: boolean;
  isDarkHn?: boolean;
}) {
  const un = node.authorUsername;
  const display = un ? `@${un}` : node.authorLabel;
  if (un) {
    const href = `/user/${encodeURIComponent(un)}`;
    if (visualStyle === "hn") {
      const cls = isDarkHn
        ? "font-bold text-zinc-100 hover:underline"
        : "font-bold text-zinc-900 hover:underline";
      if (embedMode) {
        return (
          <a href={href} target="_blank" rel="noopener noreferrer" className={cls}>
            {display}
          </a>
        );
      }
      return (
        <Link href={href} className={cls}>
          {display}
        </Link>
      );
    }
    return (
      <Link href={href} className="font-medium text-violet-200 hover:text-lime-200 hover:underline">
        {display}
      </Link>
    );
  }
  if (visualStyle === "hn") {
    return (
      <span className={isDarkHn ? "font-bold text-zinc-100" : "font-bold text-zinc-900"}>
        {display}
      </span>
    );
  }
  return <span className="font-medium text-violet-200">{display}</span>;
}

export function CommentThreadClient({
  nodes,
  context,
  visualStyle = "galaxy",
  emptyHint,
  embedMode,
  embedTheme,
  embedId,
  readOnlyEmbed,
}: {
  nodes: CommentNode[];
  context: ThreadContext;
  visualStyle?: "galaxy" | "hn";
  emptyHint?: string;
  embedMode?: boolean;
  embedTheme?: "light" | "dark";
  embedId?: string;
  readOnlyEmbed?: boolean;
}) {
  const { ready, authenticated, getAccessToken } = useAppAuth();
  const mounted = useSyncExternalStore(emptySubscribe, () => true, () => false);
  const [viewerId, setViewerId] = useState<string | null>(null);
  const [voted, setVoted] = useState<Set<string>>(() => new Set());
  const [scoreOverride, setScoreOverride] = useState<Record<string, number>>({});
  const [voteError, setVoteError] = useState<string | null>(null);
  const votingIdsRef = useRef<Set<string>>(new Set());

  const votesUrl = commentVotesUrl(context);
  const votesKey =
    context.mode === "domain"
      ? `d:${context.hostname}`
      : context.mode === "place"
        ? `p:${context.lat},${context.lng}`
        : context.mode === "podcast"
          ? `o:${context.podcastId}`
        : context.mode === "star"
          ? `s:${context.simbadOid}`
          : context.mode === "kalshi"
            ? `k:${context.ticker}`
            : `t:${context.chainId}:${context.txHash}`;

  useEffect(() => {
    if (readOnlyEmbed) {
      setViewerId(null);
      setVoted(new Set());
      setVoteError(null);
      return;
    }
    if (!ready) return;
    if (!authenticated) {
      setViewerId(null);
      setVoted(new Set());
      setVoteError(null);
      return;
    }
    let active = true;
    void (async () => {
      try {
        const token = await getAccessToken();
        if (!token || !active) return;
        const h = { Authorization: `Bearer ${token}` };
        const [meRes, voteRes] = await Promise.all([
          fetch("/api/me", { headers: h }),
          fetch(votesUrl, { headers: h }),
        ]);
        if (!active) return;
        if (meRes.ok) {
          const me = (await meRes.json()) as { id: string };
          setViewerId(me.id);
        }
        if (voteRes.ok) {
          const j = (await voteRes.json()) as { commentIds: string[] };
          setVoted(new Set(j.commentIds));
        }
      } catch {
        /* ignore transient hydration fetch failure */
      }
    })();
    return () => {
      active = false;
    };
  }, [ready, authenticated, readOnlyEmbed, getAccessToken, votesUrl, votesKey]);

  async function vote(
    commentId: string,
    source?: "comment" | "protocol",
    cidHash?: string | null,
  ) {
    if (readOnlyEmbed) return;
    if (votingIdsRef.current.has(commentId)) return;
    votingIdsRef.current.add(commentId);
    setVoteError(null);
    try {
      if (source === "protocol") {
        const sendProtocolVote = async (forceRefreshSession: boolean) => {
          let authBearer: string | null = null;
          let signedVote: ReturnType<typeof signWebVotePayload> | undefined;
          let usedDelegated = false;

          if (cidHash && viewerId) {
            if (forceRefreshSession) {
              clearWebDelegatedSession();
            }
            const delegated = await getOrCreateWebDelegatedSession(getAccessToken, viewerId);
            if (delegated) {
              authBearer = delegated.sessionToken;
              usedDelegated = true;
              signedVote = signWebVotePayload({
                session: delegated,
                commentId,
                commentCidHash: cidHash,
                value: 1,
              });
            }
          }
          if (!authBearer) {
            authBearer = await getAccessToken();
          }
          if (!authBearer) {
            return { res: null as Response | null, usedDelegated };
          }

          const res = await fetch(`/api/v1/comment/${encodeURIComponent(commentId)}/vote`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${authBearer}`,
            },
            body: JSON.stringify({
              voteType: "up",
              ...(signedVote ? { signedVote } : {}),
            }),
          });
          return { res, usedDelegated };
        };

        let attempt = await sendProtocolVote(false);
        if (attempt.res?.status === 401 && attempt.usedDelegated) {
          clearWebDelegatedSession();
          attempt = await sendProtocolVote(true);
        }
        if (!attempt.res) {
          setVoteError("Sign in again to upvote this comment.");
          return;
        }
        if (!attempt.res.ok) {
          const errJson = (await attempt.res.json().catch(() => null)) as {
            error?: string;
          } | null;
          setVoteError(errJson?.error ?? "Could not record upvote. Please try again.");
          return;
        }
        const j = (await attempt.res.json()) as { score?: number };
        if (typeof j.score === "number") {
          setScoreOverride((prev) => ({ ...prev, [commentId]: j.score! }));
        }
        setVoted((prev) => new Set(prev).add(commentId));
        return;
      }

      const token = await getAccessToken();
      if (!token) {
        setVoteError("Sign in again to upvote this comment.");
        return;
      }
      const res = await fetch(`/api/comments/${encodeURIComponent(commentId)}/vote`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
        },
      });
      if (!res.ok) {
        const errJson = (await res.json().catch(() => null)) as {
          error?: string;
        } | null;
        setVoteError(errJson?.error ?? "Could not record upvote. Please try again.");
        return;
      }
      const j = (await res.json()) as { score: number };
      setScoreOverride((prev) => ({ ...prev, [commentId]: j.score }));
      setVoted((prev) => new Set(prev).add(commentId));
    } catch {
      setVoteError("Network error while recording your upvote. Please try again.");
    } finally {
      votingIdsRef.current.delete(commentId);
    }
  }

  const hint =
    emptyHint ??
    (context.mode === "domain"
      ? "No comments yet. Sign in and leave the first note for this domain."
      : context.mode === "place"
        ? "No comments yet for this place. Sign in and start the thread."
        : context.mode === "podcast"
          ? "No comments yet for this podcast. Sign in and start the thread."
        : context.mode === "star"
          ? "No comments for this object yet. Sign in and start the thread."
          : context.mode === "kalshi"
            ? "No commentary on this market yet. Sign in and start the thread."
            : "No notes on this tx yet. Sign in and start the thread.");

  if (nodes.length === 0) {
    if (visualStyle === "hn") {
      return (
        <p
          className={`text-[12px] ${
            embedTheme === "dark" ? "text-zinc-400" : "text-[#828282]"
          }`}
        >
          {hint}
        </p>
      );
    }
    return <p className="text-sm text-white/60">{hint}</p>;
  }

  const effectiveViewerId = authenticated && !readOnlyEmbed ? viewerId : null;

  const ulClass =
    visualStyle === "hn"
      ? "w-full min-w-0 space-y-3"
      : "w-full min-w-0 space-y-4";

  return (
    <>
      {voteError ? (
        <p
          role="alert"
          className={`mb-2 rounded border px-2.5 py-1.5 text-xs ${
            visualStyle === "hn" && embedTheme !== "dark"
              ? "border-red-300 bg-red-50 text-red-700"
              : "border-red-500/40 bg-red-950/60 text-red-200"
          }`}
        >
          {voteError}
        </p>
      ) : null}
      <ul className={ulClass}>
        {nodes.map((n) => (
          <CommentBranch
            key={n.id}
            node={n}
            context={context}
            viewerId={effectiveViewerId}
            voted={voted}
            scoreOverride={scoreOverride}
            onVote={vote}
            visualStyle={visualStyle}
            embedMode={embedMode}
            embedTheme={embedTheme}
            embedId={embedId}
            readOnlyEmbed={readOnlyEmbed}
            mounted={mounted}
          />
        ))}
      </ul>
    </>
  );
}

function CommentBranch({
  node,
  context,
  viewerId,
  voted,
  scoreOverride,
  onVote,
  visualStyle,
  embedMode,
  embedTheme,
  embedId,
  readOnlyEmbed,
  mounted,
}: {
  node: CommentNode;
  context: ThreadContext;
  viewerId: string | null;
  voted: Set<string>;
  scoreOverride: Record<string, number>;
  onVote: (id: string, source?: "comment" | "protocol", cidHash?: string | null) => void;
  visualStyle: "galaxy" | "hn";
  embedMode?: boolean;
  embedTheme?: "light" | "dark";
  embedId?: string;
  readOnlyEmbed?: boolean;
  mounted: boolean;
}) {
  const rel = mounted ? formatShortRelative(node.createdAt) : "";
  const score = scoreOverride[node.id] ?? node.score;
  const isOwn = !readOnlyEmbed && viewerId !== null && node.authorUserId === viewerId;
  const hasVoted = !readOnlyEmbed && voted.has(node.id);
  const canVote = !readOnlyEmbed && viewerId !== null && !isOwn && !hasVoted;
  const embedOpts = embedMode ? { embedMode, embedTheme, embedId } : undefined;
  const base = threadBaseUrl(context, embedOpts);
  const replyHref = threadReplyUrl(context, node.id, embedOpts);
  const externalReplyHref = `https://www.commentprotocol.com${threadReplyUrl(context, node.id)}`;
  const parentHref =
    node.parentId != null ? `${base}#c-${node.parentId}` : null;
  const clickablePageUrl = isSafeHttpUrl(node.pageUrl) ? node.pageUrl : null;
  const isDarkHn = visualStyle === "hn" && embedTheme === "dark";
  const badgeNode = node as CommentNode & CommentAuthorBadgeFields;

  if (visualStyle === "hn") {
    return (
      <li
        id={`c-${node.id}`}
        className={`min-w-0 max-w-full overflow-hidden rounded border px-2.5 py-2 text-xs sm:px-3 ${
          isDarkHn
            ? "border-zinc-700 bg-zinc-900 text-zinc-100"
            : "border-zinc-300 bg-[#f6f6ef] text-zinc-900"
        }`}
      >
        <div
          className={`mb-1 flex items-start justify-between gap-2 text-[11px] sm:gap-3 ${
            isDarkHn ? "text-zinc-400" : "text-zinc-600"
          }`}
        >
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
              <CommentAuthorLink
                node={node}
                visualStyle="hn"
                embedMode={embedMode}
                isDarkHn={isDarkHn}
              />
              <CommenterBadgesInline
                username={node.authorUsername}
                badges={badgeNode.authorBadges}
                streakDays={badgeNode.authorStreakDays}
                og69Verified={badgeNode.authorOg69Verified}
                humanityVerified={badgeNode.authorHumanityVerified}
                gitcoinVerified={badgeNode.authorGitcoinVerified}
                variant={isDarkHn ? "dark" : "light"}
                embedMode={embedMode}
              />
              <span
                suppressHydrationWarning
                className={isDarkHn ? "text-zinc-400" : "text-zinc-500"}
              >
                {rel}
              </span>
              {isOwn ? (
                <span className={isDarkHn ? "text-zinc-400" : "text-zinc-500"}>
                  (you)
                </span>
              ) : null}
              {hasVoted ? (
                <span className={isDarkHn ? "text-amber-300" : "text-amber-800"}>
                  · voted
                </span>
              ) : null}
            </div>
            {clickablePageUrl ? (
              <a
                href={clickablePageUrl}
                target="_blank"
                rel="noopener noreferrer"
                title={clickablePageUrl}
                className={`mt-0.5 block max-w-full truncate font-mono text-[10px] underline ${
                  isDarkHn
                    ? "text-zinc-400 decoration-zinc-600 hover:text-sky-300 hover:decoration-sky-300"
                    : "text-zinc-600 decoration-zinc-400/70 hover:text-blue-700 hover:decoration-blue-700"
                }`}
              >
                {clickablePageUrl}
              </a>
            ) : null}
          </div>
          {canVote ? (
            <button
              type="button"
              onClick={() => onVote(node.id, node.source, node.cidHash)}
              className={`shrink-0 cursor-pointer font-mono font-bold ${
                isDarkHn
                  ? "text-amber-300 hover:text-amber-200"
                  : "text-amber-800 hover:text-amber-950"
              }`}
              aria-label="Upvote"
              title="Upvote comment"
            >
              ▲ {score}
            </button>
          ) : (
            <span
              className={`shrink-0 font-mono font-bold ${
                isDarkHn ? "text-amber-300" : "text-amber-800"
              }`}
            >
              ▲ {score}
            </span>
          )}
        </div>
        <p
          className={`whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-sm ${
            isDarkHn ? "text-zinc-100" : "text-zinc-900"
          }`}
        >
          {node.body}
        </p>
        <div
          className={`mt-1.5 flex flex-wrap gap-x-3 text-[11px] ${
            isDarkHn ? "text-zinc-400" : "text-zinc-600"
          }`}
        >
          {parentHref ? (
            <a
              href={parentHref}
              className={
                isDarkHn
                  ? "underline hover:text-zinc-100"
                  : "underline hover:text-zinc-900"
              }
            >
              parent
            </a>
          ) : null}
          {readOnlyEmbed ? (
            <a
              href={externalReplyHref}
              target="_blank"
              rel="noopener noreferrer"
              className={
                isDarkHn
                  ? "underline hover:text-zinc-100"
                  : "underline hover:text-zinc-900"
              }
            >
              reply / tip ↗
            </a>
          ) : (
            <>
              <Link
                href={replyHref}
                className={
                  isDarkHn
                    ? "underline hover:text-zinc-100"
                    : "underline hover:text-zinc-900"
                }
              >
                reply
              </Link>
              <CommentTipButton
                commentId={node.id}
                recipientUserId={node.authorUserId}
                recipientUsername={node.authorUsername}
                authorLabel={node.authorLabel}
                isOwn={isOwn}
                dark={isDarkHn}
                embedMode={embedMode}
              />
            </>
          )}
        </div>
        {node.children.length > 0 ? (
          <ul
            className={`mt-2.5 ml-1 min-w-0 space-y-2 border-l-2 pl-2 sm:ml-2 sm:pl-3 ${
              isDarkHn ? "border-zinc-700" : "border-zinc-300"
            }`}
          >
            {node.children.map((c) => (
              <CommentBranch
                key={c.id}
                node={c}
                context={context}
                viewerId={viewerId}
                voted={voted}
                scoreOverride={scoreOverride}
                onVote={onVote}
                visualStyle={visualStyle}
                embedMode={embedMode}
                embedTheme={embedTheme}
                embedId={embedId}
                readOnlyEmbed={readOnlyEmbed}
                mounted={mounted}
              />
            ))}
          </ul>
        ) : null}
      </li>
    );
  }

  const time = mounted
    ? new Date(node.createdAt).toLocaleString(undefined, {
        dateStyle: "medium",
        timeStyle: "short",
      })
    : "";

  return (
    <li id={`c-${node.id}`} className="min-w-0 max-w-full border-l-2 border-white/15 pl-3 text-sm sm:pl-4">
      <div className="flex flex-wrap items-baseline gap-2 text-white/90">
        <CommentAuthorLink node={node} visualStyle="galaxy" embedMode={embedMode} />
        <CommenterBadgesInline
          username={node.authorUsername}
          badges={badgeNode.authorBadges}
          streakDays={badgeNode.authorStreakDays}
          og69Verified={badgeNode.authorOg69Verified}
          humanityVerified={badgeNode.authorHumanityVerified}
          gitcoinVerified={badgeNode.authorGitcoinVerified}
          variant="dark"
          embedMode={embedMode}
        />
        <span suppressHydrationWarning className="text-white/40">
          {time ? `· ${time}` : ""}
        </span>
        <span className="text-white/50">
          {score} {score === 1 ? "point" : "points"}
        </span>
        {canVote ? (
          <button
            type="button"
            onClick={() => onVote(node.id, node.source, node.cidHash)}
            className="text-xs font-medium text-violet-300 hover:text-lime-300 hover:underline"
          >
            ▲ upvote
          </button>
        ) : null}
        {isOwn ? (
          <span className="text-xs text-white/35">(your comment)</span>
        ) : null}
        {hasVoted ? (
          <span className="text-xs text-lime-300/80">voted</span>
        ) : null}
      </div>
      <p className="mt-1 whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-white/85">
        {node.body}
      </p>
      <div className="mt-1 flex flex-wrap gap-3 text-xs text-violet-300/90">
        {parentHref ? (
          <a href={parentHref} className="hover:underline">
            parent
          </a>
        ) : null}
        {readOnlyEmbed ? (
          <a
            href={externalReplyHref}
            target="_blank"
            rel="noopener noreferrer"
            className="hover:underline"
          >
            reply / tip ↗
          </a>
        ) : (
          <>
            <Link href={replyHref} className="hover:underline">
              reply
            </Link>
            <CommentTipButton
              commentId={node.id}
              recipientUserId={node.authorUserId}
              recipientUsername={node.authorUsername}
              authorLabel={node.authorLabel}
              isOwn={isOwn}
              dark
              embedMode={embedMode}
            />
          </>
        )}
      </div>
      {node.children.length > 0 ? (
        <ul className="mt-4 space-y-4">
          {node.children.map((c) => (
            <CommentBranch
              key={c.id}
              node={c}
              context={context}
              viewerId={viewerId}
              voted={voted}
              scoreOverride={scoreOverride}
              onVote={onVote}
              visualStyle={visualStyle}
              embedMode={embedMode}
              embedTheme={embedTheme}
              embedId={embedId}
              readOnlyEmbed={readOnlyEmbed}
              mounted={mounted}
            />
          ))}
        </ul>
      ) : null}
    </li>
  );
}
