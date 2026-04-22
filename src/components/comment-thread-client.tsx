"use client";

import Link from "next/link";
import { useAppAuth } from "@/components/app-auth-context";
import { useEffect, useState } from "react";
import type { CommentNode } from "@/lib/comments";
import type { ThreadContext } from "@/lib/comment-navigation";
import { commentVotesUrl, threadBaseUrl, threadReplyUrl } from "@/lib/comment-navigation";
import { formatShortRelative } from "@/lib/relative-time";

function CommentAuthorLink({
  node,
  visualStyle,
}: {
  node: CommentNode;
  visualStyle: "galaxy" | "hn";
}) {
  const un = node.authorUsername;
  if (un) {
    const href = `/user/${encodeURIComponent(un)}`;
    if (visualStyle === "hn") {
      return (
        <Link
          href={href}
          className="font-medium text-zinc-300 underline decoration-zinc-400/60 hover:text-zinc-100"
        >
          {node.authorLabel}
        </Link>
      );
    }
    return (
      <Link href={href} className="font-medium text-violet-200 hover:text-lime-200 hover:underline">
        {node.authorLabel}
      </Link>
    );
  }
  if (visualStyle === "hn") {
    return <span className="font-medium text-zinc-300">{node.authorLabel}</span>;
  }
  return <span className="font-medium text-violet-200">{node.authorLabel}</span>;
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

  async function vote(commentId: string) {
    const token = await getAccessToken();
    if (!token) return;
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
      ? "space-y-3"
      : "space-y-4";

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
  onVote: (id: string) => void;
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

  if (visualStyle === "hn") {
    return (
      <li
        id={`c-${node.id}`}
        className="rounded-md border border-white/25 bg-black/30 px-2.5 py-2 text-[12px] leading-snug text-zinc-100"
      >
        <div className="flex gap-2">
          <div className="flex w-5 shrink-0 flex-col items-center text-zinc-400">
            {canVote ? (
              <button
                type="button"
                onClick={() => onVote(node.id)}
                className="leading-none hover:text-zinc-100"
                aria-label="Upvote"
              >
                ▲
              </button>
            ) : (
              <span className="leading-none opacity-40">▲</span>
            )}
            <span className="text-[11px]">{score}</span>
          </div>
          <div className="min-w-0 flex-1">
            <div className="text-[11px] text-zinc-400">
              <CommentAuthorLink node={node} visualStyle="hn" />
              <span> {rel}</span>
              {isOwn ? <span> (you)</span> : null}
              {hasVoted ? <span> · voted</span> : null}
            </div>
            <p className="mt-0.5 whitespace-pre-wrap text-zinc-100">{node.body}</p>
            <div className="mt-1 flex flex-wrap gap-x-2 text-[11px] text-zinc-400">
              {parentHref ? (
                <a href={parentHref} className="underline hover:text-zinc-100">
                  parent
                </a>
              ) : null}
              <Link
                href={threadReplyUrl(context, node.id)}
                className="underline hover:text-zinc-100"
              >
                reply
              </Link>
            </div>
            {node.children.length > 0 ? (
              <ul className="mt-3 ml-2 space-y-2 border-l border-white/20 pl-3">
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
          </div>
        </div>
      </li>
    );
  }

  const time = new Date(node.createdAt).toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });

  return (
    <li id={`c-${node.id}`} className="border-l-2 border-white/15 pl-4 text-sm">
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
      <p className="mt-1 whitespace-pre-wrap text-white/85">{node.body}</p>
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
