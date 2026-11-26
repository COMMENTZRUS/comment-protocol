"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import { useAppAuth } from "@/components/app-auth-context";
import { PrizePoolPanel } from "@/components/prize-pool-panel";
import { useSendTransaction } from "@privy-io/react-auth";

type MemeItem = {
  id: string;
  title: string;
  imageUrl: string;
  createdAt: string;
  authorLabel: string;
  authorUsername: string | null;
  authorWalletAddress?: string | null;
  score: number;
};

type CommentNode = {
  id: string;
  body: string;
  createdAt: string;
  authorLabel: string;
  authorUsername: string | null;
  children: CommentNode[];
};

const EVM_ADDRESS_RE = /^0x[a-fA-F0-9]{40}$/;
const ETH_DECIMAL_RE = /^(?:\d{1,12}(?:\.\d{1,18})?|\.\d{1,18})$/;
const WEI_PER_ETH = BigInt("1000000000000000000");
const MAX_ETH_TIP_WEI = BigInt("1000000") * WEI_PER_ETH;
const EXPECTED_ETH_CHAIN_ID = (() => {
  const raw = Number(process.env.NEXT_PUBLIC_ETH_PRIZE_CHAIN_ID ?? "1");
  return Number.isInteger(raw) && raw > 0 ? raw : 1;
})();

function parseEthToWei(raw: string): bigint | null {
  const trimmed = raw.trim();
  if (!ETH_DECIMAL_RE.test(trimmed)) {
    return null;
  }
  const [wholePart, fracPart = ""] = trimmed.split(".");
  try {
    const whole = wholePart ? BigInt(wholePart) : BigInt(0);
    const frac = fracPart ? BigInt(fracPart.padEnd(18, "0")) : BigInt(0);
    const wei = whole * WEI_PER_ETH + frac;
    return wei > BigInt(0) && wei <= MAX_ETH_TIP_WEI ? wei : null;
  } catch {
    return null;
  }
}

export function MemesBoardClient() {
  const searchParams = useSearchParams();
  const { ready, authenticated, login, logout, getAccessToken } = useAppAuth();
  const { sendTransaction } = useSendTransaction();
  const [memes, setMemes] = useState<MemeItem[]>([]);
  const [commentsByMeme, setCommentsByMeme] = useState<Record<string, CommentNode[]>>({});
  const [draftByMeme, setDraftByMeme] = useState<Record<string, string>>({});
  const [postingFor, setPostingFor] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [commentMemeId, setCommentMemeId] = useState<string | null>(null);
  const [donateMemeId, setDonateMemeId] = useState<string | null>(null);
  const [tipMemeId, setTipMemeId] = useState<string | null>(null);
  const [tipAmount, setTipAmount] = useState("");
  const [tipPending, setTipPending] = useState(false);
  const [tipError, setTipError] = useState<string | null>(null);
  const [tipSuccess, setTipSuccess] = useState<string | null>(null);
  const [votedMemeIds, setVotedMemeIds] = useState<Set<string>>(() => new Set());
  const [scoreOverride, setScoreOverride] = useState<Record<string, number>>({});

  useEffect(() => {
    let active = true;
    void (async () => {
      const res = await fetch("/api/memes", { cache: "no-store" });
      if (!res.ok || !active) return;
      const data = (await res.json()) as { memes: MemeItem[] };
      setMemes(data.memes);
    })();
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (!authenticated) {
      setVotedMemeIds(new Set());
      return;
    }
    let active = true;
    void (async () => {
      const token = await getAccessToken();
      if (!token || !active) return;
      const res = await fetch("/api/me/meme-votes", {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok || !active) return;
      const data = (await res.json()) as { memeIds: string[] };
      setVotedMemeIds(new Set(data.memeIds ?? []));
    })();
    return () => {
      active = false;
    };
  }, [authenticated, getAccessToken]);

  useEffect(() => {
    if (memes.length === 0) return;
    void Promise.all(
      memes.map(async (meme) => {
        if (commentsByMeme[meme.id]) return;
        await loadCommentsForMeme(meme.id);
      })
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [memes]);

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
    const res = await fetch(`/api/memes/${encodeURIComponent(memeId)}/comments`, {
      cache: "no-store",
    });
    if (!res.ok) return;
    const data = (await res.json()) as { comments: CommentNode[] };
    setCommentsByMeme((prev) => ({ ...prev, [memeId]: data.comments }));
  }

  async function onOpenComments(memeId: string) {
    setCommentMemeId(memeId);
    if (commentsByMeme[memeId]) return;
    await loadCommentsForMeme(memeId);
  }

  async function postComment(memeId: string) {
    const text = (draftByMeme[memeId] ?? "").trim();
    if (!text) return;
    if (!authenticated) {
      login();
      return;
    }
    setPostingFor(memeId);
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
        setError(j?.error ?? "Could not post comment");
        return;
      }
      setDraftByMeme((prev) => ({ ...prev, [memeId]: "" }));
      await loadCommentsForMeme(memeId);
    } finally {
      setPostingFor(null);
    }
  }

  async function onMemeVote(memeId: string) {
    if (!authenticated) {
      login();
      return;
    }
    if (votedMemeIds.has(memeId)) return;
    const token = await getAccessToken();
    if (!token) return;
    const res = await fetch(`/api/memes/${encodeURIComponent(memeId)}/vote`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
    const payload = (await res.json().catch(() => null)) as { score?: number; error?: string } | null;
    if (!res.ok && res.status !== 409) return;
    if (typeof payload?.score === "number") {
      setScoreOverride((prev) => ({ ...prev, [memeId]: payload.score as number }));
    }
    setVotedMemeIds((prev) => new Set(prev).add(memeId));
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
    if (!EVM_ADDRESS_RE.test(recipient)) {
      setTipError("Creator wallet is not a valid EVM (0x) address.");
      return;
    }
    const wei = parseEthToWei(tipAmount);
    if (wei === null) {
      setTipError("Enter a valid positive ETH amount (up to 18 decimals).");
      return;
    }

    setTipPending(true);
    setTipError(null);
    setTipSuccess(null);
    try {
      const tx = await sendTransaction({
        to: recipient as `0x${string}`,
        value: wei,
        chainId: EXPECTED_ETH_CHAIN_ID,
      });
      setTipSuccess(`Sent: ${tx.hash}`);
      setTipAmount("");
    } catch (e) {
      setTipError(e instanceof Error ? e.message : "Tip failed.");
    } finally {
      setTipPending(false);
    }
  }

  return (
    <section className="memes-board">
      <div className="memes-topbar">
        <button
          type="button"
          className="btn-mock-auth btn-mock-auth--purple"
          onClick={() => {
            window.location.href = "/download";
          }}
        >
          download
        </button>
        <button
          type="button"
          className="btn-mock-auth btn-mock-auth--green"
          onClick={() => (authenticated ? void logout() : login())}
        >
          {authenticated ? "sign out" : "login / sign up"}
        </button>
      </div>
      {error ? <p className="meme-board-error">{error}</p> : null}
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
              <img src={meme.imageUrl} alt={meme.title} className="meme-image" />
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
              💬 {totalComments(commentsByMeme[meme.id] ?? [])} · ⬆️{" "}
              {scoreOverride[meme.id] ?? meme.score}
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

