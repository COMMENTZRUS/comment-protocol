"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import { useAppAuth } from "@/components/app-auth-context";
import { useSendTransaction } from "@privy-io/react-auth";

type MemeItem = {
  id: string;
  title: string;
  imageUrl: string;
  createdAt: string;
  authorLabel: string;
  authorUsername: string | null;
  authorWalletAddress?: string | null;
};

type CommentNode = {
  id: string;
  body: string;
  createdAt: string;
  authorLabel: string;
  authorUsername: string | null;
  children: CommentNode[];
};

export function MemesBoardClient() {
  const searchParams = useSearchParams();
  const { ready, authenticated, login, logout, getAccessToken } = useAppAuth();
  const { sendTransaction } = useSendTransaction();
  const [memes, setMemes] = useState<MemeItem[]>([]);
  const [commentsByMeme, setCommentsByMeme] = useState<Record<string, CommentNode[]>>({});
  const [draftByMeme, setDraftByMeme] = useState<Record<string, string>>({});
  const [postingFor, setPostingFor] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tipMemeId, setTipMemeId] = useState<string | null>(null);
  const [tipAmount, setTipAmount] = useState("");
  const [tipPending, setTipPending] = useState(false);
  const [tipError, setTipError] = useState<string | null>(null);
  const [tipSuccess, setTipSuccess] = useState<string | null>(null);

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
    if (memes.length === 0) return;
    void Promise.all(
      memes.map(async (meme) => {
        const res = await fetch(`/api/memes/${encodeURIComponent(meme.id)}/comments`, {
          cache: "no-store",
        });
        if (!res.ok) return;
        const data = (await res.json()) as { comments: CommentNode[] };
        setCommentsByMeme((prev) => ({ ...prev, [meme.id]: data.comments }));
      })
    );
  }, [memes]);

  const highlightMemeId = searchParams.get("meme")?.trim() ?? "";

  useEffect(() => {
    if (!highlightMemeId) return;
    const el = document.getElementById(`meme-${highlightMemeId}`);
    if (el) {
      el.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }, [highlightMemeId, memes]);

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
      const commentsRes = await fetch(`/api/memes/${encodeURIComponent(memeId)}/comments`, {
        cache: "no-store",
      });
      if (commentsRes.ok) {
        const data = (await commentsRes.json()) as { comments: CommentNode[] };
        setCommentsByMeme((prev) => ({ ...prev, [memeId]: data.comments }));
      }
    } finally {
      setPostingFor(null);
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
    if (!meme.authorWalletAddress) {
      setTipError("No wallet linked for this meme yet.");
      return;
    }
    const amount = Number(tipAmount.trim());
    if (!Number.isFinite(amount) || amount <= 0) {
      setTipError("Enter a valid positive ETH amount.");
      return;
    }
    const wei = BigInt(Math.floor(amount * 1e18));
    if (wei <= BigInt(0)) {
      setTipError("Tip amount is too small.");
      return;
    }

    setTipPending(true);
    setTipError(null);
    setTipSuccess(null);
    try {
      const tx = await sendTransaction({
        to: meme.authorWalletAddress as `0x${string}`,
        value: wei,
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
          className="memes-auth-btn"
          onClick={() => (authenticated ? void logout() : login())}
        >
          {authenticated ? "Logout" : "Login"}
        </button>
      </div>
      <div className="memes-title-wrap">
        <img src="/memes/canvas.png?v=4" alt="Meme of the Day" className="memes-title-image" />
      </div>
      {error ? <p className="meme-board-error">{error}</p> : null}
      <div className="memes-grid">
        {[...memes].reverse().map((meme) => (
          <article key={meme.id} id={`meme-${meme.id}`} className="meme-row">
            <div className="meme-image-wrap">
              <img src={meme.imageUrl} alt={meme.title} className="meme-image" />
            </div>
            <div className="meme-commentary">
              <div className="meme-topline">
                <p className="meme-commentary-title">{meme.title}</p>
                <button
                  type="button"
                  className="meme-tip-emoji"
                  title="Tip this meme creator"
                  aria-label="Tip this meme creator"
                  onClick={() => {
                    setTipMemeId(meme.id);
                    setTipAmount("");
                    setTipError(null);
                    setTipSuccess(null);
                  }}
                >
                  <span aria-hidden>💸</span>
                  <span className="meme-tip-text">Tip</span>
                </button>
              </div>
              <p className="meme-commentary-meta">
                @
                {meme.authorUsername ? (
                  <Link
                    href={`/user/${encodeURIComponent(meme.authorUsername)}`}
                    className="font-semibold text-blue-800 underline decoration-blue-400 hover:text-blue-950"
                  >
                    {meme.authorLabel}
                  </Link>
                ) : (
                  <span className="font-semibold">{meme.authorLabel}</span>
                )}{" "}
                · {new Date(meme.createdAt).toLocaleDateString()}
              </p>
              <div className="meme-comment-list">
                <CommentList nodes={commentsByMeme[meme.id] ?? []} />
              </div>
              <div className="meme-inline-comment-form">
                <textarea
                  className="meme-inline-textarea"
                  rows={3}
                  maxLength={8000}
                  placeholder="Add comment..."
                  value={draftByMeme[meme.id] ?? ""}
                  onChange={(e) =>
                    setDraftByMeme((prev) => ({ ...prev, [meme.id]: e.target.value }))
                  }
                />
                <button
                  type="button"
                  className="meme-inline-btn"
                  disabled={!ready || postingFor === meme.id || !(draftByMeme[meme.id] ?? "").trim()}
                  onClick={() => void postComment(meme.id)}
                >
                  {postingFor === meme.id ? "Posting..." : "Comment"}
                </button>
              </div>
            </div>
          </article>
        ))}
      </div>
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

