"use client";

import Link from "next/link";
import { useState } from "react";
import { useAppAuth } from "@/components/app-auth-context";
import { formatMicroUsdc, parseUsdcToMicro } from "@/lib/format";

type Props = {
  commentId: string;
  recipientUserId?: string | null;
  recipientUsername?: string | null;
  authorLabel: string;
  isOwn?: boolean;
  dark?: boolean;
  embedMode?: boolean;
};

export function CommentTipButton({
  commentId,
  recipientUserId,
  recipientUsername,
  authorLabel,
  isOwn,
  dark,
  embedMode,
}: Props) {
  const { authenticated, login, getAccessToken } = useAppAuth();
  const [open, setOpen] = useState(false);
  const [amount, setAmount] = useState("1");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [needsFunding, setNeedsFunding] = useState(false);
  const [success, setSuccess] = useState<string | null>(null);

  if (isOwn) return null;
  const cleanLabel = (recipientUsername ? `@${recipientUsername}` : authorLabel || "").trim();
  if (!cleanLabel) return null;

  async function onSend() {
    if (!authenticated) {
      login();
      return;
    }
    const micro = parseUsdcToMicro(amount, {
      minMicro: BigInt(10_000),
      maxMicro: BigInt("1000000000"),
    });
    if (!micro) {
      setError("Enter $0.01 – $1,000 USDC.");
      setNeedsFunding(false);
      return;
    }

    setPending(true);
    setError(null);
    setNeedsFunding(false);
    setSuccess(null);
    try {
      const token = await getAccessToken();
      if (!token) {
        login();
        return;
      }
      const res = await fetch("/api/wallets/me/tip", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          ...(recipientUserId ? { recipientUserId } : {}),
          ...(recipientUsername ? { recipientUsername } : {}),
          amountUsdc: amount.trim(),
          commentId,
        }),
      });
      const payload = (await res.json().catch(() => null)) as {
        amountMicroUsdc?: string;
        error?: string;
      } | null;
      if (!res.ok) {
        const msg = payload?.error || `Tip failed (${res.status})`;
        setError(msg);
        if (/insufficient tip jar/i.test(msg)) {
          setNeedsFunding(true);
        }
        return;
      }
      setSuccess(
        `Tipped ${formatMicroUsdc(payload?.amountMicroUsdc ?? micro)} USDC!`
      );
      setAmount("1");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Tip failed.");
    } finally {
      setPending(false);
    }
  }

  if (!open) {
    return (
      <button
        type="button"
        onClick={() => {
          setOpen(true);
          setError(null);
          setSuccess(null);
        }}
        title={`Tip ${cleanLabel} USDC from your Tip Jar`}
        className={`cursor-pointer underline ${
          dark
            ? "text-emerald-300 hover:text-emerald-200"
            : "text-emerald-800 hover:text-emerald-950"
        }`}
      >
        💰 tip
      </button>
    );
  }

  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      <span className="inline-flex items-center gap-1">
        <span>$</span>
        <input
          type="text"
          inputMode="decimal"
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
          aria-label="Tip amount in USDC"
          className={`w-14 rounded border px-1.5 py-0.5 font-mono text-[11px] ${
            dark
              ? "border-zinc-600 bg-zinc-800 text-zinc-100"
              : "border-zinc-400 bg-white text-zinc-900"
          }`}
        />
        <span>USDC</span>
      </span>
      <button
        type="button"
        disabled={pending}
        onClick={() => void onSend()}
        className={`cursor-pointer rounded border px-1.5 py-0.5 font-bold disabled:opacity-50 ${
          dark
            ? "border-emerald-500 bg-emerald-700 text-white hover:bg-emerald-600"
            : "border-zinc-900 bg-emerald-600 text-white hover:bg-emerald-700"
        }`}
      >
        {pending ? "…" : "send"}
      </button>
      <button
        type="button"
        onClick={() => {
          setOpen(false);
          setError(null);
          setSuccess(null);
        }}
        aria-label="Cancel tip"
        className="cursor-pointer px-1 opacity-75 hover:opacity-100"
      >
        ✕
      </button>
      {error ? (
        <span className={dark ? "text-red-300" : "text-red-700"}>
          {error}{" "}
          {needsFunding ? (
            embedMode ? (
              <a
                href="/profile"
                target="_blank"
                rel="noopener noreferrer"
                className="font-bold underline"
              >
                Fund Tip Jar ↗
              </a>
            ) : (
              <Link href="/profile" className="font-bold underline">
                Fund Tip Jar
              </Link>
            )
          ) : null}
        </span>
      ) : null}
      {success ? (
        <span className={dark ? "font-bold text-emerald-300" : "font-bold text-emerald-800"}>
          {success}
        </span>
      ) : null}
    </span>
  );
}
