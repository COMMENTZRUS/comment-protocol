"use client";

import { useEffect, useState } from "react";
import { CommentTrustBadge } from "@/components/protocol-embed/CommentTrustBadge";
import { EmbedHeightReporter } from "@/components/embed-height-reporter";
import {
  CommenterBadgesInline,
  type EarnedEmojiBadge,
} from "@/components/commenter-badges-inline";
import { formatCompactRelative } from "@/lib/relative-time";

type ProtocolCommentNode = {
  id: string;
  authorWallet: string;
  authorUsername: string | null;
  body: string;
  score: number;
  commitmentStatus: string;
  authorHumanityTier?: number;
  authorBadges?: EarnedEmojiBadge[];
  authorStreakDays?: number;
  authorHumanityVerified?: boolean;
  authorGitcoinVerified?: boolean;
  authorOg69Verified?: boolean;
  authorReputationUsdc?: number;
  verifiedOnChain?: boolean;
  onChainBatchId?: string | null;
  commitTxSignature?: string | null;
  createdAt: string;
  replies: ProtocolCommentNode[];
};

function CommentRow({
  node,
  depth = 0,
  dark = false,
}: {
  node: ProtocolCommentNode;
  depth?: number;
  dark?: boolean;
}) {
  const author = node.authorUsername ?? node.authorWallet.slice(0, 8);
  return (
    <div style={{ marginLeft: Math.min(depth, 5) * 16, marginBottom: 10 }}>
      <div
        style={{
          fontSize: 11,
          color: dark ? "#a1a1aa" : "#828282",
          marginBottom: 2,
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          gap: "4px",
        }}
      >
        <strong style={{ color: dark ? "#fafafa" : "#000" }}>{author}</strong>
        <CommenterBadgesInline
          username={node.authorUsername}
          badges={node.authorBadges}
          streakDays={node.authorStreakDays}
          og69Verified={node.authorOg69Verified}
          humanityVerified={node.authorHumanityVerified}
          gitcoinVerified={node.authorGitcoinVerified}
          variant={dark ? "dark" : "light"}
          embedMode
        />
        <span>
          · {formatCompactRelative(node.createdAt)} · {node.score} pts
        </span>
        <CommentTrustBadge
          commitmentStatus={node.commitmentStatus}
          verifiedOnChain={node.verifiedOnChain}
          humanityTier={node.authorHumanityTier}
          humanityVerified={node.authorHumanityVerified}
          gitcoinVerified={node.authorGitcoinVerified}
          onChainBatchId={node.onChainBatchId}
          commitTxSignature={node.commitTxSignature}
          commentId={node.id}
        />
      </div>
      <div
        style={{
          fontSize: 13,
          color: dark ? "#e4e4e7" : "#222",
          lineHeight: 1.45,
          wordBreak: "break-word",
        }}
      >
        {node.body}
      </div>
      {node.replies.map((r) => (
        <CommentRow key={r.id} node={r} depth={depth + 1} dark={dark} />
      ))}
    </div>
  );
}

export function ProtocolEmbedClient({
  appId,
  targetHash,
  targetUrl,
  theme = "light",
  embedId = "",
}: {
  appId: string;
  targetHash: string;
  targetUrl: string;
  theme?: "light" | "dark";
  embedId?: string;
}) {
  const [comments, setComments] = useState<ProtocolCommentNode[]>([]);
  const [sort, setSort] = useState("reputation");
  const [filter, setFilter] = useState("all");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const dark = theme === "dark";

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      setLoading(true);
      setError(null);
      const params = new URLSearchParams({ appId, sort, filter });
      try {
        const r = await fetch(`/api/v1/thread/${targetHash}?${params}`);
        if (!r.ok) throw new Error(`Thread ${r.status}`);
        const data = (await r.json()) as { comments?: ProtocolCommentNode[] };
        if (!cancelled) setComments(data.comments ?? []);
      } catch (e: unknown) {
        if (!cancelled)
          setError(e instanceof Error ? e.message : "Failed to load");
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [appId, targetHash, sort, filter]);

  let threadLink = "https://www.commentprotocol.com";
  try {
    const u = new URL(targetUrl);
    const host = u.hostname.toLowerCase().replace(/^www\./, "");
    if (host) {
      threadLink = `https://www.commentprotocol.com/thread/${encodeURIComponent(host)}?url=${encodeURIComponent(targetUrl)}`;
    }
  } catch {
    // fallback
  }

  return (
    <div
      style={{
        fontFamily: "Verdana, Geneva, sans-serif",
        background: dark ? "#09090b" : "#f6f6ef",
        color: dark ? "#f4f4f5" : "#222",
        minHeight: "100%",
        padding: 12,
      }}
    >
      <EmbedHeightReporter embedId={embedId} />
      <div
        style={{
          maxWidth: 680,
          margin: "0 auto",
          border: dark ? "2px solid #3f3f46" : "2px solid #18181b",
          background: dark ? "#18181b" : "#ffffff",
          borderRadius: 4,
          overflow: "hidden",
        }}
      >
        <div
          style={{
            background: dark ? "#09090b" : "#18181b",
            color: "#ffffff",
            padding: "8px 12px",
            fontSize: 11,
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            gap: 8,
            flexWrap: "wrap",
          }}
        >
          <span style={{ fontWeight: 700, wordBreak: "break-all" }}>
            Comment Protocol v1 · {targetUrl}
          </span>
          <a
            href={threadLink}
            target="_blank"
            rel="noreferrer"
            style={{ color: "#fcd34d", fontWeight: 700, whiteSpace: "nowrap" }}
          >
            Join / Post ↗
          </a>
        </div>

        <div style={{ padding: 12 }}>
          <div
            style={{
              fontSize: 11,
              marginBottom: 12,
              color: dark ? "#a1a1aa" : "#666",
            }}
          >
            Sort:{" "}
            {(["reputation", "newest", "verified_human_first"] as const).map(
              (s) => (
                <button
                  key={s}
                  type="button"
                  onClick={() => setSort(s)}
                  style={{
                    marginRight: 6,
                    cursor: "pointer",
                    fontWeight: sort === s ? "bold" : "normal",
                    background: "none",
                    border: "none",
                    color:
                      sort === s
                        ? dark
                          ? "#fff"
                          : "#000"
                        : dark
                        ? "#a1a1aa"
                        : "#828282",
                    fontSize: 11,
                  }}
                >
                  {s.replace(/_/g, " ")}
                </button>
              )
            )}
            {" · "}
            <button
              type="button"
              onClick={() =>
                setFilter(filter === "all" ? "verified_human" : "all")
              }
              style={{
                cursor: "pointer",
                fontWeight: filter === "verified_human" ? "bold" : "normal",
                background: "none",
                border: "none",
                color:
                  filter === "verified_human"
                    ? dark
                      ? "#fff"
                      : "#000"
                    : dark
                    ? "#a1a1aa"
                    : "#828282",
                fontSize: 11,
              }}
            >
              {filter === "verified_human"
                ? "verified humans only"
                : "all comments"}
            </button>
          </div>

          {loading && <div style={{ fontSize: 12 }}>Loading…</div>}
          {error && (
            <div style={{ fontSize: 12, color: dark ? "#f87171" : "#c00" }}>
              {error}
            </div>
          )}
          {!loading && !error && comments.length === 0 && (
            <div style={{ fontSize: 12, color: dark ? "#a1a1aa" : "#828282" }}>
              No signed protocol comments for this URL yet.{" "}
              <a
                href={threadLink}
                target="_blank"
                rel="noreferrer"
                style={{ color: dark ? "#fcd34d" : "#000", fontWeight: 700 }}
              >
                Be the first to comment ↗
              </a>
            </div>
          )}
          {comments.map((c) => (
            <CommentRow key={c.id} node={c} dark={dark} />
          ))}

          <div
            style={{
              marginTop: 14,
              paddingTop: 8,
              borderTop: dark ? "1px solid #27272a" : "1px solid #e4e4e7",
              fontSize: 11,
              display: "flex",
              justifyContent: "space-between",
              gap: 8,
              flexWrap: "wrap",
            }}
          >
            <a
              href="https://www.commentprotocol.com"
              target="_blank"
              rel="noreferrer"
              style={{ color: dark ? "#a1a1aa" : "#828282" }}
            >
              Powered by Comment Protocol
            </a>
            <a
              href="https://www.commentprotocol.com/developers"
              target="_blank"
              rel="noreferrer"
              style={{ color: dark ? "#a1a1aa" : "#828282" }}
            >
              Embed on your site
            </a>
          </div>
        </div>
      </div>
    </div>
  );
}
