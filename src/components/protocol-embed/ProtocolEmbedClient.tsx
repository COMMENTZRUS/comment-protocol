"use client";

import { useEffect, useState } from "react";
import { CommentTrustBadge } from "@/components/protocol-embed/CommentTrustBadge";

type ProtocolCommentNode = {
  id: string;
  authorWallet: string;
  authorUsername: string | null;
  body: string;
  score: number;
  commitmentStatus: string;
  authorHumanityTier?: number;
  verifiedOnChain?: boolean;
  onChainBatchId?: string | null;
  commitTxSignature?: string | null;
  createdAt: string;
  replies: ProtocolCommentNode[];
};

function timeSince(iso: string): string {
  const seconds = Math.floor((Date.now() - new Date(iso).getTime()) / 1000);
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / 86400)}d`;
}

function CommentRow({ node, depth = 0 }: { node: ProtocolCommentNode; depth?: number }) {
  const author = node.authorUsername ?? node.authorWallet.slice(0, 8);
  return (
    <div style={{ marginLeft: depth * 16, marginBottom: 10 }}>
      <div style={{ fontSize: 11, color: "#828282", marginBottom: 2 }}>
        <strong style={{ color: "#000" }}>{author}</strong> · {timeSince(node.createdAt)} · {node.score} pts
        <CommentTrustBadge
          commitmentStatus={node.commitmentStatus}
          verifiedOnChain={node.verifiedOnChain}
          humanityTier={node.authorHumanityTier}
          onChainBatchId={node.onChainBatchId}
          commitTxSignature={node.commitTxSignature}
          commentId={node.id}
        />
      </div>
      <div style={{ fontSize: 13, color: "#222", lineHeight: 1.45 }}>{node.body}</div>
      {node.replies.map((r) => (
        <CommentRow key={r.id} node={r} depth={depth + 1} />
      ))}
    </div>
  );
}

export function ProtocolEmbedClient({
  appId,
  targetHash,
  targetUrl,
}: {
  appId: string;
  targetHash: string;
  targetUrl: string;
}) {
  const [comments, setComments] = useState<ProtocolCommentNode[]>([]);
  const [sort, setSort] = useState("reputation");
  const [filter, setFilter] = useState("all");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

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
        if (!cancelled) setError(e instanceof Error ? e.message : "Failed to load");
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [appId, targetHash, sort, filter]);

  return (
    <div style={{ fontFamily: "Verdana, Geneva, sans-serif", background: "#f6f6ef", minHeight: "100vh", padding: 12 }}>
      <div style={{ maxWidth: 640, margin: "0 auto" }}>
        <div style={{ fontSize: 11, color: "#828282", marginBottom: 8 }}>
          Comment Protocol · <span style={{ wordBreak: "break-all" }}>{targetUrl}</span>
        </div>
        <div style={{ fontSize: 11, marginBottom: 12 }}>
          Sort:{" "}
          {(["reputation", "newest", "verified_human_first"] as const).map((s) => (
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
                color: sort === s ? "#000" : "#828282",
                fontSize: 11,
              }}
            >
              {s.replace(/_/g, " ")}
            </button>
          ))}
          {" · "}
          <button
            type="button"
            onClick={() => setFilter(filter === "all" ? "verified_human" : "all")}
            style={{
              cursor: "pointer",
              fontWeight: filter === "verified_human" ? "bold" : "normal",
              background: "none",
              border: "none",
              color: filter === "verified_human" ? "#000" : "#828282",
              fontSize: 11,
            }}
          >
            {filter === "verified_human" ? "verified humans only" : "all comments"}
          </button>
        </div>
        {loading && <div style={{ fontSize: 12 }}>Loading…</div>}
        {error && <div style={{ fontSize: 12, color: "#c00" }}>{error}</div>}
        {!loading && !error && comments.length === 0 && (
          <div style={{ fontSize: 12, color: "#828282" }}>No comments yet.</div>
        )}
        {comments.map((c) => (
          <CommentRow key={c.id} node={c} />
        ))}
        <div style={{ marginTop: 16, fontSize: 11 }}>
          <a href={`https://www.commentprotocol.com`} target="_blank" rel="noreferrer" style={{ color: "#828282" }}>
            Powered by Comment Protocol
          </a>
        </div>
      </div>
    </div>
  );
}
