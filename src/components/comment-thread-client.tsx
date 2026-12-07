"use client";

import Link from "next/link";
import { useAppAuth } from "@/components/app-auth-context";
import { useEffect, useState } from "react";
import type { CommentNode } from "@/lib/comments";
import type { ThreadContext } from "@/lib/comment-navigation";
import { commentVotesUrl, threadBaseUrl, threadReplyUrl } from "@/lib/comment-navigation";
import { formatShortRelative } from "@/lib/relative-time";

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
}: {
  node: CommentNode;
  visualStyle: "galaxy" | "hn";
}) {
  const un = node.authorUsername;
  const display = un ? `@${un}` : node.authorLabel;
  if (un) {
    const href = `/user/${encodeURIComponent(un)}`;
    if (visualStyle === "hn") {
      return (
        <Link
          href={href}
          className="font-bold text-zinc-900 hover:underline"
        >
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
    return <span className="font-bold text-zinc-900">{display}</span>;
  }
  return <span className="font-medium text-violet-200">{display}</span>;
}

export function CommentThreadClient({
  nodes,
  context,
  visualStyle = "galaxy",
  emptyHint,
}: {
  nodes: CommentNode[];
  context: ThreadContext;
  visualStyle?: "galaxy" | "hn";
  emptyHint?: string;
}) {
  const { ready, authenticated, getAccessToken } = useAppAuth();
  const [viewerId, setViewerId] = useState<string | null>(null);
  const [voted, setVoted] = useState<Set<string>>(() => new Set());
  const [scoreOverride, setScoreOverride] = useState<Record<string, number>>({});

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
    if (!ready || !authenticated) return;
    let active = true;
    void (async () => {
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
    })();
    return () => {
      active = false;
    };
  }, [ready, authenticated, getAccessToken, votesUrl, votesKey]);

  async function vote(commentId: string, source?: "comment" | "protocol") {
    const token = await getAccessToken();
    if (!token) return;
    if (source === "protocol") {
      const res = await fetch(`/api/v1/comment/${encodeURIComponent(commentId)}/vote`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ voteType: "up" }),
      });
      if (!res.ok) return;
      const j = (await res.json()) as { score?: number };
      if (typeof j.score === "number") {
        setScoreOverride((prev) => ({ ...prev, [commentId]: j.score! }));
      }
      setVoted((prev) => new Set(prev).add(commentId));
      return;
    }
    const res = await fetch(`/api/comments/${commentId}/vote`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });
    if (!res.ok) return;
    const j = (await res.json()) as { score: number };
    setScoreOverride((prev) => ({ ...prev, [commentId]: j.score }));
    setVoted((prev) => new Set(prev).add(commentId));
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
        <p className="text-[12px] text-[#828282]">{hint}</p>
      );
    }
    return <p className="text-sm text-white/60">{hint}</p>;
  }

  const effectiveViewerId = authenticated ? viewerId : null;

  const ulClass =
    visualStyle === "hn"
      ? "w-full min-w-0 space-y-3"
      : "w-full min-w-0 space-y-4";

  return (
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
        />
      ))}
    </ul>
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
}: {
  node: CommentNode;
  context: ThreadContext;
  viewerId: string | null;
  voted: Set<string>;
  scoreOverride: Record<string, number>;
  onVote: (id: string, source?: "comment" | "protocol") => void;
  visualStyle: "galaxy" | "hn";
}) {
  const rel = formatShortRelative(node.createdAt);
  const score = scoreOverride[node.id] ?? node.score;
  const isOwn = viewerId !== null && node.authorUserId === viewerId;
  const hasVoted = voted.has(node.id);
  const canVote = viewerId !== null && !isOwn && !hasVoted;
  const base = threadBaseUrl(context);
  const parentHref =
    node.parentId != null ? `${base}#c-${node.parentId}` : null;
  const clickablePageUrl = isSafeHttpUrl(node.pageUrl) ? node.pageUrl : null;

  if (visualStyle === "hn") {
    return (
      <li
        id={`c-${node.id}`}
        className="min-w-0 max-w-full overflow-hidden rounded border border-zinc-300 bg-[#f6f6ef] px-2.5 py-2 text-xs text-zinc-900 sm:px-3"
      >
        <div className="mb-1 flex items-start justify-between gap-2 text-[11px] text-zinc-600 sm:gap-3">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
              <CommentAuthorLink node={node} visualStyle="hn" />
              <span className="text-zinc-500">{rel}</span>
              {isOwn ? <span className="text-zinc-500">(you)</span> : null}
              {hasVoted ? <span className="text-amber-800">· voted</span> : null}
            </div>
            {clickablePageUrl ? (
              <a
                href={clickablePageUrl}
                target="_blank"
                rel="noopener noreferrer"
                title={clickablePageUrl}
                className="mt-0.5 block max-w-full truncate font-mono text-[10px] text-zinc-600 underline decoration-zinc-400/70 hover:text-blue-700 hover:decoration-blue-700"
              >
                {clickablePageUrl}
              </a>
            ) : null}
          </div>
          {canVote ? (
            <button
              type="button"
              onClick={() => onVote(node.id, node.source)}
              className="shrink-0 cursor-pointer font-mono font-bold text-amber-800 hover:text-amber-950"
              aria-label="Upvote"
              title="Upvote comment"
            >
              ▲ {score}
            </button>
          ) : (
            <span className="shrink-0 font-mono font-bold text-amber-800">
              ▲ {score}
            </span>
          )}
        </div>
        <p className="whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-sm text-zinc-900">
          {node.body}
        </p>
        <div className="mt-1.5 flex flex-wrap gap-x-3 text-[11px] text-zinc-600">
          {parentHref ? (
            <a href={parentHref} className="underline hover:text-zinc-900">
              parent
            </a>
          ) : null}
          <Link
            href={threadReplyUrl(context, node.id)}
            className="underline hover:text-zinc-900"
          >
            reply
          </Link>
        </div>
        {node.children.length > 0 ? (
          <ul className="mt-2.5 ml-1 min-w-0 space-y-2 border-l-2 border-zinc-300 pl-2 sm:ml-2 sm:pl-3">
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
              />
            ))}
          </ul>
        ) : null}
      </li>
    );
  }

  const time = new Date(node.createdAt).toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });

  return (
    <li id={`c-${node.id}`} className="min-w-0 max-w-full border-l-2 border-white/15 pl-3 text-sm sm:pl-4">
      <div className="flex flex-wrap items-baseline gap-2 text-white/90">
        <CommentAuthorLink node={node} visualStyle="galaxy" />
        <span className="text-white/40">· {time}</span>
        <span className="text-white/50">
          {score} {score === 1 ? "point" : "points"}
        </span>
        {canVote ? (
          <button
            type="button"
            onClick={() => onVote(node.id)}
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
        <Link
          href={threadReplyUrl(context, node.id)}
          className="hover:underline"
        >
          reply
        </Link>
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
            />
          ))}
        </ul>
      ) : null}
    </li>
  );
}
