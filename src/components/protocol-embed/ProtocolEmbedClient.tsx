"use client";

import { useEffect, useState } from "react";
import { CommentTrustBadge } from "@/components/protocol-embed/CommentTrustBadge";
import { EmbedHeightReporter } from "@/components/embed-height-reporter";
import {
  CommenterBadgesInline,
  type EarnedEmojiBadge,
} from "@/components/commenter-badges-inline";
import { formatCompactRelative } from "@/lib/relative-time";

const PRIVATE_OR_INTRANET_TLDS = [
  ".localhost",
  ".local",
  ".internal",
  ".home",
  ".corp",
  ".intranet",
  ".lan",
  ".localdomain",
  ".arpa",
];

function isPrivateIpv4(a: number, b: number, c: number, d: number): boolean {
  if (
    !Number.isInteger(a) ||
    !Number.isInteger(b) ||
    !Number.isInteger(c) ||
    !Number.isInteger(d) ||
    a < 0 ||
    a > 255 ||
    b < 0 ||
    b > 255 ||
    c < 0 ||
    c > 255 ||
    d < 0 ||
    d > 255
  ) {
    return true;
  }
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24
  if (a >= 224) return true; // multicast + reserved
  return false;
}

export function isPrivateOrIntranetHost(rawHost: string): boolean {
  const host = rawHost
    .trim()
    .toLowerCase()
    .replace(/^\[/, "")
    .replace(/\]$/, "")
    .replace(/\.+$/, "");
  if (!host) return true;
  if (host === "localhost" || host === "ip6-localhost" || host === "ip6-loopback") {
    return true;
  }
  for (const suffix of PRIVATE_OR_INTRANET_TLDS) {
    if (host.endsWith(suffix)) return true;
  }

  // IPv4 literal check (WHATWG URL normalizes hex/octal/decimal IPv4 into dotted quad)
  const ipv4Match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    return isPrivateIpv4(
      Number(ipv4Match[1]),
      Number(ipv4Match[2]),
      Number(ipv4Match[3]),
      Number(ipv4Match[4]),
    );
  }

  // IPv6 literal check
  if (host.includes(":")) {
    const cleanV6 = host.split("%")[0] ?? host;
    if (
      cleanV6 === "::" ||
      cleanV6 === "::1" ||
      /^0+(?::0+){7}$/.test(cleanV6) ||
      /^0+(?::0+){6}:0*1$/.test(cleanV6)
    ) {
      return true;
    }
    // IPv4-mapped IPv6 (e.g., ::ffff:127.0.0.1 or ::ffff:7f00:1)
    const v4MappedDotted = cleanV6.match(
      /^::ffff:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/,
    );
    if (v4MappedDotted) {
      return isPrivateIpv4(
        Number(v4MappedDotted[1]),
        Number(v4MappedDotted[2]),
        Number(v4MappedDotted[3]),
        Number(v4MappedDotted[4]),
      );
    }
    const v4MappedHex = cleanV6.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (v4MappedHex) {
      const hi = parseInt(v4MappedHex[1], 16);
      const lo = parseInt(v4MappedHex[2], 16);
      return isPrivateIpv4((hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff);
    }
    // ULA (fc00::/7), link-local (fe80::/10), site-local (fec0::/10), multicast (ff00::/8)
    const firstHextet = cleanV6.split(":")[0] || "";
    if (/^(fc|fd|fe[89ab]|fec|fed|fee|fef|ff)[0-9a-f]{0,2}$/.test(firstHextet)) {
      return true;
    }
    return false;
  }

  // Reject single-label intranet hostnames without a dot (e.g., `intranet`, `metadata`)
  if (!host.includes(".")) return true;
  return false;
}

/**
 * Validates an http(s) page URL, strips embedded credentials (`user:pass@`),
 * and rejects private/loopback/link-local/intranet hosts (M-15).
 */
export function parseSafePageUrl(raw?: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (isPrivateOrIntranetHost(parsed.hostname)) return null;
    parsed.username = "";
    parsed.password = "";
    return parsed.toString();
  } catch {
    return null;
  }
}

export type ProtocolCommentNode = {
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

  const safeTargetUrl = parseSafePageUrl(targetUrl);
  let threadLink = "https://www.commentprotocol.com";
  if (safeTargetUrl) {
    try {
      const u = new URL(safeTargetUrl);
      const host = u.hostname.toLowerCase().replace(/^www\./, "");
      if (host) {
        threadLink = `https://www.commentprotocol.com/thread/${encodeURIComponent(host)}?url=${encodeURIComponent(safeTargetUrl)}`;
      }
    } catch {
      // fallback
    }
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
            Comment Protocol v1 · {safeTargetUrl ?? "Invalid URL"}
          </span>
          <a
            href={threadLink}
            target="_blank"
            rel="noopener noreferrer"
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
                rel="noopener noreferrer"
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
              rel="noopener noreferrer"
              style={{ color: dark ? "#a1a1aa" : "#828282" }}
            >
              Powered by Comment Protocol
            </a>
            <a
              href="https://www.commentprotocol.com/developers"
              target="_blank"
              rel="noopener noreferrer"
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
