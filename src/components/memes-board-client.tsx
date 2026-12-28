"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { useAppAuth } from "@/components/app-auth-context";
import { PrizePoolPanel } from "@/components/prize-pool-panel";
import type { CommentNode } from "@/lib/comments";
import { isValidEthAddress } from "@/lib/format";

type MemeItem = {
  id: string;
  title: string;
  imageUrl: string;
  createdAt: string;
  authorLabel: string;
  authorUsername: string | null;
  authorWalletAddress?: string | null;
  score: number;
  commentCount?: number;
  _count?: { comments?: number };
};

const ETH_DECIMAL_RE = /^(?:\d+(?:\.\d{1,18})?|\.\d{1,18})$/;
const WEI_PER_ETH = BigInt("1000000000000000000");

function parseEthToWei(raw: string): bigint | null {
  const trimmed = raw.trim();
  if (!ETH_DECIMAL_RE.test(trimmed)) {
    return null;
  }
  const [wholePart, fracPart = ""] = trimmed.split(".");
  const whole = wholePart ? BigInt(wholePart) : BigInt(0);
  const frac = fracPart ? BigInt(fracPart.padEnd(18, "0")) : BigInt(0);
  const wei = whole * WEI_PER_ETH + frac;
  return wei > BigInt(0) ? wei : null;
}

export function MemesBoardClient() {
  const searchParams = useSearchParams();
  const { ready, authenticated, login, getAccessToken, sendPrivyEthTransaction } =
    useAppAuth();
  const [memes, setMemes] = useState<MemeItem[]>([]);
  const [loadingMemes, setLoadingMemes] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [commentsByMeme, setCommentsByMeme] = useState<Record<string, CommentNode[]>>({});
  const [draftByMeme, setDraftByMeme] = useState<Record<string, string>>({});
  const [postingFor, setPostingFor] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [commentError, setCommentError] = useState<string | null>(null);
  const [commentMemeId, setCommentMemeId] = useState<string | null>(null);
  const [donateMemeId, setDonateMemeId] = useState<string | null>(null);
  const [tipMemeId, setTipMemeId] = useState<string | null>(null);
  const [tipAmount, setTipAmount] = useState("");
  const [tipPending, setTipPending] = useState(false);
  const [tipError, setTipError] = useState<string | null>(null);
  const [tipSuccess, setTipSuccess] = useState<string | null>(null);
  const [votedMemeIds, setVotedMemeIds] = useState<Set<string>>(() => new Set());
  const [scoreOverride, setScoreOverride] = useState<Record<string, number>>({});
  const votingIdsRef = useRef<Set<string>>(new Set());

  const loadMemes = useCallback(async () => {
    setLoadingMemes(true);
    setLoadError(null);
    try {
      const res = await fetch("/api/memes", { cache: "no-store" });
      const data = (await res.json().catch(() => null)) as
        | { memes?: MemeItem[]; error?: string }
        | null;
      if (!res.ok) {
        setLoadError(data?.error ?? `Could not load memes (${res.status})`);
        return;
      }
      setMemes(data?.memes ?? []);
    } catch {
      setLoadError("Network error while loading memes.");
    } finally {
      setLoadingMemes(false);
    }
  }, []);

  useEffect(() => {
    void loadMemes();
  }, [loadMemes]);

  useEffect(() => {
    if (!authenticated) {
      setVotedMemeIds(new Set());
      return;
    }
    let active = true;
    void (async () => {
      try {
        const token = await getAccessToken();
        if (!token || !active) return;
        const res = await fetch("/api/me/meme-votes", {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (!res.ok || !active) return;
        const data = (await res.json().catch(() => null)) as
          | { memeIds?: string[] }
          | null;
        if (!active) return;
        setVotedMemeIds(new Set(data?.memeIds ?? []));
      } catch {
        // Non-fatal vote status prefetch
      }
    })();
    return () => {
      active = false;
    };
  }, [authenticated, getAccessToken]);

  const highlightMemeId = searchParams.get("meme")?.trim() ?? "";

  useEffect(() => {
    if (!highlightMemeId) return;
    const el = document.getElementById(`meme-${highlightMemeId}`);
    if (el) {
      el.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }, [highlightMemeId, memes]);

  function totalComments(nodes: CommentNode[]): number {
    return nodes.reduce((sum, n) => sum + 1 + totalComments(n.children), 0);
  }

  async function loadCommentsForMeme(memeId: string) {
    try {
      const res = await fetch(`/api/memes/${encodeURIComponent(memeId)}/comments`, {
        cache: "no-store",
      });
      if (!res.ok) {
        const j = (await res.json().catch(() => null)) as { error?: string } | null;
        setCommentError(j?.error ?? `Could not load comments (${res.status}).`);
        return;
      }
      const data = (await res.json().catch(() => null)) as
        | { comments?: CommentNode[] }
        | null;
      if (data?.comments) {
        setCommentsByMeme((prev) => ({ ...prev, [memeId]: data.comments ?? [] }));
      }
    } catch {
      setCommentError("Network error while loading comments.");
    }
  }

  async function onOpenComments(memeId: string) {
    setCommentError(null);
    setCommentMemeId(memeId);
    if (commentsByMeme[memeId]) return;
    await loadCommentsForMeme(memeId);
  }

  async function postComment(memeId: string) {
    if (postingFor === memeId) return;
    const text = (draftByMeme[memeId] ?? "").trim();
    if (!text) return;
    if (!authenticated) {
      login();
      return;
    }
    setPostingFor(memeId);
    setCommentError(null);
    setError(null);
    try {
      const token = await getAccessToken();
      const res = await fetch(`/api/memes/${encodeURIComponent(memeId)}/comments`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ body: text }),
      });
      if (!res.ok) {
        const j = (await res.json().catch(() => null)) as { error?: string } | null;
        setCommentError(j?.error ?? "Could not post comment.");
        return;
      }
      setDraftByMeme((prev) => ({ ...prev, [memeId]: "" }));
      await loadCommentsForMeme(memeId);
    } catch {
      setCommentError("Network error while posting comment. Please try again.");
    } finally {
      setPostingFor(null);
    }
  }

  async function onMemeVote(memeId: string) {
    if (!authenticated) {
      login();
      return;
    }
    if (votedMemeIds.has(memeId) || votingIdsRef.current.has(memeId)) return;
    votingIdsRef.current.add(memeId);
    setError(null);
    try {
      const token = await getAccessToken();
      if (!token) return;
      const res = await fetch(`/api/memes/${encodeURIComponent(memeId)}/vote`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      });
      const payload = (await res.json().catch(() => null)) as {
        score?: number;
        error?: string;
      } | null;
      if (!res.ok && res.status !== 409) {
        setError(payload?.error ?? "Could not record upvote. Please try again.");
        return;
      }
      if (typeof payload?.score === "number") {
        setScoreOverride((prev) => ({ ...prev, [memeId]: payload.score as number }));
      }
      setVotedMemeIds((prev) => new Set(prev).add(memeId));
    } catch {
      setError("Network error while recording upvote. Please try again.");
    } finally {
      votingIdsRef.current.delete(memeId);
    }
  }

  async function submitTip() {
    if (!tipMemeId || tipPending) return;
    const meme = memes.find((entry) => entry.id === tipMemeId);
    if (!meme) return;
    if (!authenticated) {
      login();
      return;
    }
    const recipient = meme.authorWalletAddress?.trim() ?? "";
    if (!recipient) {
      setTipError("No wallet linked for this meme yet.");
      return;
    }
    if (!isValidEthAddress(recipient)) {
      setTipError("Creator wallet is not a valid EVM (0x) address.");
      return;
    }
    const wei = parseEthToWei(tipAmount);
    if (wei === null) {
      setTipError("Enter a valid positive ETH amount (up to 18 decimals).");
      return;
    }
    if (!sendPrivyEthTransaction) {
      setTipError("Connect an Ethereum wallet in your account to send ETH tips.");
      return;
    }

    setTipPending(true);
    setTipError(null);
    setTipSuccess(null);
    try {
      const hash = await sendPrivyEthTransaction({
        to: recipient as `0x${string}`,
        value: wei,
        chainId: 1,
      });
      setTipSuccess(`Sent: ${hash}`);
      setTipAmount("");
    } catch (e) {
      setTipError(e instanceof Error ? e.message : "Tip failed.");
    } finally {
      setTipPending(false);
    }
  }

  return (
    <section className="memes-board">
      {error ? <p className="meme-board-error">{error}</p> : null}
      {loadingMemes ? (
        <div className="card text-center">
          <p className="info-text">Loading memes…</p>
        </div>
      ) : loadError ? (
        <div className="card space-y-2 text-center">
          <p className="text-sm font-semibold text-red-700">{loadError}</p>
          <button
            type="button"
            onClick={() => void loadMemes()}
            className="cursor-pointer border-2 border-zinc-900 bg-white px-3 py-1 text-xs font-bold text-zinc-900 hover:bg-zinc-100"
          >
            Retry
          </button>
        </div>
      ) : memes.length === 0 ? (
        <div className="card text-center">
          <p className="info-text">No memes posted yet.</p>
        </div>
      ) : null}
      <div className="memes-grid">
        {memes.map((meme, idx) => (
          <article key={meme.id} id={`meme-${meme.id}`} className="meme-row">
            <div className="meme-image-wrap">
              {idx === 0 ? (
                <img
                  src="/meme-of-the-day-title.svg"
                  alt="Meme of the Day"
                  className="meme-first-header-image"
                />
              ) : null}
              <img
                src={meme.imageUrl}
                alt={meme.title}
                referrerPolicy="no-referrer"
                className="meme-image"
              />
            </div>
            <div className="meme-caption">
              <p className="meme-caption-title">{meme.title}</p>
              <p className="meme-caption-meta">
                @
                {meme.authorUsername ? (
                  <Link
                    href={`/user/${encodeURIComponent(meme.authorUsername)}`}
                    className="font-semibold text-blue-200 underline decoration-blue-400 hover:text-blue-100"
                  >
                    {meme.authorLabel}
                  </Link>
                ) : (
                  <span className="font-semibold">{meme.authorLabel}</span>
                )}{" "}
                · {new Date(meme.createdAt).toLocaleDateString()}
              </p>
            </div>
            <div className="meme-actions">
              <button
                type="button"
                className="meme-action-emoji"
                title="Comments"
                aria-label="Open comments"
                onClick={() => void onOpenComments(meme.id)}
              >
                💬
              </button>
              <button
                type="button"
                className="meme-action-emoji"
                title="Tip this meme creator"
                aria-label="Tip this meme creator"
                onClick={() => {
                  setTipMemeId(meme.id);
                  setTipAmount("");
                  setTipError(null);
                  setTipSuccess(null);
                }}
              >
                💸
              </button>
              <button
                type="button"
                className="meme-action-emoji"
                title="Upvote meme"
                aria-label="Upvote meme"
                disabled={votedMemeIds.has(meme.id)}
                onClick={() => void onMemeVote(meme.id)}
              >
                {votedMemeIds.has(meme.id) ? "✅" : "⬆️"}
              </button>
              <button
                type="button"
                title="Donate USDC to this meme's prize pool"
                aria-label="Donate USDC to this meme's prize pool"
                onClick={() => setDonateMemeId(meme.id)}
                className="inline-flex h-9 w-9 cursor-pointer items-center justify-center rounded-md border-2 border-zinc-900 bg-green-500 text-xl font-black leading-none text-white shadow-[2px_2px_0_#18181b] hover:bg-green-600"
              >
                +
              </button>
            </div>
            <p className="meme-stats-inline">
              💬{" "}
              {commentsByMeme[meme.id]
                ? totalComments(commentsByMeme[meme.id])
                : (meme.commentCount ?? meme._count?.comments ?? 0)}{" "}
              · ⬆️ {scoreOverride[meme.id] ?? meme.score}
            </p>
          </article>
        ))}
      </div>
      {donateMemeId ? (
        <div className="meme-tip-modal-backdrop" onClick={() => setDonateMemeId(null)}>
          <div className="meme-tip-modal !max-w-2xl" onClick={(e) => e.stopPropagation()}>
            <div className="mb-2 flex items-center justify-between">
              <h4>Fund Meme USDC Prize Pool</h4>
              <button
                type="button"
                className="meme-inline-btn ghost"
                onClick={() => setDonateMemeId(null)}
              >
                Close
              </button>
            </div>
            <PrizePoolPanel
              topicType="meme"
              topicKey={donateMemeId}
              label={memes.find((m) => m.id === donateMemeId)?.title || donateMemeId}
              defaultOpenDonate
              embedded
            />
          </div>
        </div>
      ) : null}
      {commentMemeId ? (
        <div className="meme-tip-modal-backdrop" onClick={() => setCommentMemeId(null)}>
          <div className="meme-tip-modal" onClick={(e) => e.stopPropagation()}>
            <h4>Comments</h4>
            <div className="mb-3 overflow-hidden rounded border border-zinc-300">
              <PrizePoolPanel
                topicType="meme"
                topicKey={commentMemeId}
                label={memes.find((m) => m.id === commentMemeId)?.title || commentMemeId}
                embedded
              />
            </div>
            <div className="meme-comment-list">
              <CommentList nodes={commentsByMeme[commentMemeId] ?? []} />
            </div>
            <div className="meme-inline-comment-form">
              {commentError ? <p className="meme-board-error">{commentError}</p> : null}
              <textarea
                className="meme-inline-textarea"
                rows={3}
                maxLength={8000}
                placeholder="Add comment..."
                value={draftByMeme[commentMemeId] ?? ""}
                onChange={(e) =>
                  setDraftByMeme((prev) => ({ ...prev, [commentMemeId]: e.target.value }))
                }
              />
              <div className="meme-tip-actions">
                <button
                  type="button"
                  className="meme-inline-btn ghost"
                  onClick={() => setCommentMemeId(null)}
                >
                  Close
                </button>
                <button
                  type="button"
                  className="meme-inline-btn"
                  disabled={
                    !ready ||
                    postingFor === commentMemeId ||
                    !(draftByMeme[commentMemeId] ?? "").trim()
                  }
                  onClick={() => void postComment(commentMemeId)}
                >
                  {postingFor === commentMemeId ? "Posting..." : "Comment"}
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : null}
      {tipMemeId ? (
        <div className="meme-tip-modal-backdrop" onClick={() => setTipMemeId(null)}>
          <div className="meme-tip-modal" onClick={(e) => e.stopPropagation()}>
            <h4>Tip Meme Creator</h4>
            <p className="meme-tip-modal-sub">Enter amount in ETH and sign with Privy.</p>
            <input
              className="meme-inline-textarea"
              value={tipAmount}
              onChange={(e) => setTipAmount(e.target.value)}
              placeholder="0.01"
              inputMode="decimal"
            />
            {tipError ? <p className="meme-board-error">{tipError}</p> : null}
            {tipSuccess ? <p className="meme-tip-success">{tipSuccess}</p> : null}
            <div className="meme-tip-actions">
              <button
                type="button"
                className="meme-inline-btn ghost"
                onClick={() => setTipMemeId(null)}
                disabled={tipPending}
              >
                Close
              </button>
              <button
                type="button"
                className="meme-inline-btn"
                disabled={tipPending || !tipAmount.trim()}
                onClick={() => void submitTip()}
              >
                {tipPending ? "Sending..." : "Send tip"}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
}

function CommentList({ nodes }: { nodes: CommentNode[] }) {
  if (nodes.length === 0) {
    return <p className="meme-no-comments">No comments yet.</p>;
  }

  return (
    <ul className="meme-comment-node-list">
      {nodes.map((node) => (
        <li key={node.id} id={`c-${node.id}`}>
          <p className="meme-comment-line">
            <strong>
              {node.authorUsername ? (
                <Link
                  href={`/user/${encodeURIComponent(node.authorUsername)}`}
                  className="text-blue-800 underline decoration-blue-400 hover:text-blue-950"
                >
                  {node.authorLabel}
                </Link>
              ) : (
                node.authorLabel
              )}
              :
            </strong>{" "}
            {node.body}
          </p>
          {node.children.length > 0 ? <CommentList nodes={node.children} /> : null}
        </li>
      ))}
    </ul>
  );
}

