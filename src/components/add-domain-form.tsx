"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import {
  Connection,
  PublicKey,
  SystemProgram,
  Transaction,
} from "@solana/web3.js";
import { useAppAuth } from "@/components/app-auth-context";
import { PrivyConfigPlaceholder } from "@/components/privy-config-placeholder";
import { getPrivyStatus, PRIVY_SERVER_SECRET_MISSING } from "@/lib/privy-status-client";
import { getDomainMintSplitLegs } from "@/lib/domain-mint-payment";
import { normalizeHostnameInput } from "@/lib/hostname";
import {
  getBrowserSolanaRpcUrl,
  waitForSolanaTxStatus,
} from "@/lib/solana-client-rpc";

const PENDING_MINT_STORAGE_KEY = "cp_pending_domain_mint_v1";

type PendingMint = {
  hostname: string;
  paymentSignature: string;
  createdAt: number;
};

function buildDomainMintSplitTx(
  from: PublicKey,
  blockhash: string,
  lastValidBlockHeight: number
): Transaction {
  const tx = new Transaction({
    feePayer: from,
    blockhash,
    lastValidBlockHeight,
  });
  // Aggregate lamports per distinct recipient so the 97.3% / 2.7% split executes atomically in 1 tx
  const byRecipient = new Map<string, number>();
  for (const leg of getDomainMintSplitLegs()) {
    byRecipient.set(
      leg.recipient,
      (byRecipient.get(leg.recipient) ?? 0) + leg.lamports
    );
  }
  for (const [recipient, lamports] of byRecipient.entries()) {
    tx.add(
      SystemProgram.transfer({
        fromPubkey: from,
        toPubkey: new PublicKey(recipient),
        lamports,
      })
    );
  }
  return tx;
}

type SolanaProvider = {
  publicKey?: PublicKey;
  isConnected?: boolean;
  connect: (opts?: { onlyIfTrusted?: boolean }) => Promise<{ publicKey: PublicKey }>;
  signAndSendTransaction: (
    tx: Transaction,
    options?: { skipPreflight?: boolean }
  ) => Promise<{ signature: string }>;
};

function loadPendingMint(): PendingMint | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(PENDING_MINT_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PendingMint>;
    if (
      typeof parsed.hostname === "string" &&
      typeof parsed.paymentSignature === "string" &&
      parsed.hostname &&
      parsed.paymentSignature
    ) {
      // Discard stale entries older than 30 minutes
      const ageMs = Date.now() - (typeof parsed.createdAt === "number" ? parsed.createdAt : 0);
      if (ageMs < 30 * 60 * 1000) {
        return {
          hostname: parsed.hostname,
          paymentSignature: parsed.paymentSignature,
          createdAt: parsed.createdAt ?? Date.now(),
        };
      }
      window.localStorage.removeItem(PENDING_MINT_STORAGE_KEY);
    }
  } catch {
    // Ignore storage read errors
  }
  return null;
}

function savePendingMint(mint: PendingMint | null) {
  if (typeof window === "undefined") return;
  try {
    if (mint) {
      window.localStorage.setItem(PENDING_MINT_STORAGE_KEY, JSON.stringify(mint));
    } else {
      window.localStorage.removeItem(PENDING_MINT_STORAGE_KEY);
    }
  } catch {
    // Ignore storage write errors
  }
}

export function AddDomainForm() {
  const {
    ready,
    authenticated,
    login,
    getAccessToken,
    privyClientConfigured,
    solanaWalletAddress,
    isExternalSolanaWallet,
    sendPrivySolanaTransaction,
  } = useAppAuth();
  const router = useRouter();

  const [host, setHost] = useState("");
  const [msg, setMsg] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  // Saved in-progress / paid signature for safe zero-cost retry
  const [pendingMint, setPendingMint] = useState<PendingMint | null>(null);
  const [copiedSig, setCopiedSig] = useState(false);

  // Optional manual signature verification drawer
  const [showManualSig, setShowManualSig] = useState(false);
  const [manualSig, setManualSig] = useState("");

  useEffect(() => {
    const saved = loadPendingMint();
    if (saved) {
      setPendingMint(saved);
      setHost((cur) => cur || saved.hostname);
    }
  }, []);

  if (!privyClientConfigured) {
    return (
      <PrivyConfigPlaceholder
        title="Add domain requires sign-in"
        description="Privy auth is not configured, so new domains cannot be registered from the UI."
      />
    );
  }

  async function submitRegistration(
    normalizedHost: string,
    paymentSignature: string
  ): Promise<boolean> {
    setStatusMsg("3/3 Verifying finalized 2.00 SOL payment & seeding prize pool…");
    const token = await getAccessToken();
    if (!token) {
      setMsg("Could not read session. Sign in and click Retry Registration below.");
      return false;
    }

    // Retry up to 3 times if Solana RPC hasn't indexed the finalized tx yet (HTTP 202)
    for (let attempt = 0; attempt < 4; attempt++) {
      const res = await fetch("/api/domains", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ hostname: normalizedHost, paymentSignature }),
      });
      const j = (await res.json().catch(() => null)) as {
        error?: string;
        code?: string;
        hostname?: string;
      } | null;

      if (res.status === 202 && attempt < 3) {
        setStatusMsg(
          `3/3 Waiting for RPC finalization index (${attempt + 1}/3)…`
        );
        await new Promise((r) => setTimeout(r, 4_000));
        continue;
      }

      if (!res.ok) {
        if (res.status === 401 && authenticated) {
          const st = await getPrivyStatus();
          if (st && !st.serverSecretConfigured) {
            setMsg(PRIVY_SERVER_SECRET_MISSING);
            return false;
          }
        }
        setMsg(j?.error ?? "Could not add domain.");
        return false;
      }

      // Success! Clear saved signature and navigate to the brand-new domain thread
      savePendingMint(null);
      setPendingMint(null);
      setHost("");
      setManualSig("");
      setShowManualSig(false);
      setStatusMsg(null);
      router.refresh();
      if (j?.hostname) {
        router.push(`/thread/${encodeURIComponent(j.hostname)}`);
      }
      return true;
    }

    setMsg(
      "Transaction is taking longer than expected to finalize — click Retry Registration below in a few seconds."
    );
    return false;
  }

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setMsg(null);
    setStatusMsg(null);

    if (!authenticated) {
      void login();
      return;
    }

    const normalized = normalizeHostnameInput(host);
    if (!normalized) {
      setMsg("Enter a valid domain hostname (e.g. example.com).");
      return;
    }

    // If user already paid for this exact domain, retry registration without charging again!
    if (pendingMint && pendingMint.hostname === normalized) {
      setPending(true);
      try {
        await submitRegistration(pendingMint.hostname, pendingMint.paymentSignature);
      } finally {
        setPending(false);
      }
      return;
    }

    setPending(true);
    try {
      // Pre-flight check: verify session + domain availability BEFORE opening the 2.00 SOL wallet prompt
      setStatusMsg("Checking domain availability…");
      const token = await getAccessToken();
      if (!token) {
        setMsg("Could not read your session — please sign in again.");
        return;
      }
      const checkRes = await fetch(
        `/api/domains?check=${encodeURIComponent(normalized)}`,
        { cache: "no-store" }
      );
      if (checkRes.ok) {
        const checkJson = (await checkRes.json().catch(() => null)) as {
          valid?: boolean;
          exists?: boolean;
          error?: string;
        } | null;
        if (checkJson && !checkJson.valid) {
          setMsg(checkJson.error || "Invalid hostname.");
          return;
        }
        if (checkJson?.exists) {
          setMsg(
            `${normalized} already exists! Open /thread/${normalized} to join or donate to its prize pool.`
          );
          return;
        }
      }

      const paymentSignature = await chargeDomainMint(normalized);
      if (!paymentSignature) {
        return;
      }

      await submitRegistration(normalized, paymentSignature);
    } finally {
      setPending(false);
      setStatusMsg(null);
    }
  }

  async function chargeDomainMint(normalizedHost: string): Promise<string | null> {
    if (typeof window === "undefined") return null;
    const connection = new Connection(getBrowserSolanaRpcUrl(), "confirmed");

    try {
      let signature: string;
      const win = window as Window & {
        phantom?: { solana?: SolanaProvider };
        solana?: SolanaProvider;
      };
      const injectedSol = win.phantom?.solana ?? win.solana ?? null;

      // 1. If connected via Privy external Solana wallet (e.g. Phantom/Solflare), sign via Privy
      if (sendPrivySolanaTransaction && solanaWalletAddress && isExternalSolanaWallet) {
        setStatusMsg("1/3 Approve 2.00 SOL transfer in your Solana wallet…");
        const from = new PublicKey(solanaWalletAddress);
        const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash(
          "confirmed"
        );
        const tx = buildDomainMintSplitTx(from, blockhash, lastValidBlockHeight);
        signature = await sendPrivySolanaTransaction(tx, connection);
      } else if (injectedSol) {
        // 2. If signed in via Phantom ETH / Email while Phantom Solana extension is installed,
        // use the funded browser Solana extension directly instead of an empty embedded wallet!
        setStatusMsg("1/3 Approve 2.00 SOL transfer in your Phantom / Solana wallet…");
        const connected = injectedSol.publicKey
          ? { publicKey: injectedSol.publicKey }
          : await injectedSol.connect();
        const from = connected.publicKey;
        const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash(
          "confirmed"
        );
        const tx = buildDomainMintSplitTx(from, blockhash, lastValidBlockHeight);
        const sent = await injectedSol.signAndSendTransaction(tx, {
          skipPreflight: false,
        });
        signature = sent.signature;
      } else if (sendPrivySolanaTransaction && solanaWalletAddress) {
        // 3. Fallback: Privy embedded Solana wallet
        setStatusMsg("1/3 Approve 2.00 SOL transfer in your Privy Solana wallet…");
        const from = new PublicKey(solanaWalletAddress);
        const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash(
          "confirmed"
        );
        const tx = buildDomainMintSplitTx(from, blockhash, lastValidBlockHeight);
        signature = await sendPrivySolanaTransaction(tx, connection);
      } else {
        setMsg(
          "Connect a Privy Solana wallet or install Phantom/Solflare to mint a thread + prize pool."
        );
        return null;
      }

      // Immediately persist the broadcast signature so the user can NEVER lose a paid mint
      const saved: PendingMint = {
        hostname: normalizedHost,
        paymentSignature: signature,
        createdAt: Date.now(),
      };
      setPendingMint(saved);
      savePendingMint(saved);

      setStatusMsg(
        "2/3 Payment sent! Waiting for Solana finalization (~12–20 seconds)…"
      );
      await waitForSolanaTxStatus(connection, signature, "finalized", 75_000);
      return signature;
    } catch (e) {
      const m = e instanceof Error ? e.message : "Payment cancelled or failed.";
      setMsg(m);
      return null;
    }
  }

  async function handleRetrySavedMint() {
    if (!pendingMint || pending) return;
    setMsg(null);
    setPending(true);
    try {
      await submitRegistration(pendingMint.hostname, pendingMint.paymentSignature);
    } finally {
      setPending(false);
      setStatusMsg(null);
    }
  }

  async function handleManualVerifySubmit() {
    setMsg(null);
    const normalized = normalizeHostnameInput(host);
    const sig = manualSig.trim();
    if (!normalized) {
      setMsg("Enter the domain hostname above first.");
      return;
    }
    if (!sig) {
      setMsg("Paste the finalized 2.00 SOL Solana transaction signature.");
      return;
    }
    const saved: PendingMint = {
      hostname: normalized,
      paymentSignature: sig,
      createdAt: Date.now(),
    };
    setPendingMint(saved);
    savePendingMint(saved);

    setPending(true);
    try {
      await submitRegistration(normalized, sig);
    } finally {
      setPending(false);
      setStatusMsg(null);
    }
  }

  return (
    <section id="add-domain" className="space-y-2">
      <div className="card add-domain-card-compact">
        <p className="info-text font-semibold text-zinc-900 add-domain-title-inline">
          Start a Discussion: Add a Prize Pool to any Domain
        </p>
        <p className="info-text-secondary !mt-2 !text-zinc-600">
          Birth a new comment space + pre-funded prize pool for <strong>2.00 SOL</strong> —{" "}
          <strong>97.3% (1.946 SOL)</strong> immediately seeds this domain&apos;s prize pool on day 1
          and <strong>2.7% (0.054 SOL)</strong> is the Comment Protocol fee.
        </p>
        <form
          onSubmit={onSubmit}
          className="mt-4 flex flex-col gap-2 sm:flex-row sm:items-end"
        >
          <label className="flex-1 text-xs font-bold uppercase tracking-wide text-zinc-500">
            Domain / hostname
            <input
              value={host}
              onChange={(e) => setHost(e.target.value)}
              className="cp-input"
              placeholder="example.com"
            />
          </label>
          <button
            type="submit"
            disabled={
              pending ||
              !ready ||
              (authenticated && !host.trim())
            }
            className="cta cta-inline disabled:cursor-not-allowed disabled:opacity-50"
          >
            {!authenticated
              ? "mint a thread"
              : pending
                ? "Processing…"
                : "mint a thread"}
          </button>
        </form>

        {statusMsg ? (
          <p className="mt-2 text-xs font-semibold text-blue-700">{statusMsg}</p>
        ) : null}
        {msg ? <p className="mt-2 text-sm font-semibold text-red-600">{msg}</p> : null}

        {/* Saved Paid Signature Recovery Panel (prevents double-charging 2 SOL) */}
        {pendingMint && (
          <div className="mt-3 space-y-2 rounded border-2 border-emerald-700 bg-emerald-50 p-3 text-xs text-zinc-900">
            <p className="font-bold text-emerald-900">
              Saved 2.00 SOL Payment for <code>{pendingMint.hostname}</code>
            </p>
            <div className="flex flex-wrap items-center gap-2 font-mono text-[11px]">
              <span className="break-all rounded bg-white px-1.5 py-0.5 border border-emerald-200">
                {pendingMint.paymentSignature}
              </span>
              <button
                type="button"
                onClick={() => {
                  void navigator.clipboard?.writeText(pendingMint.paymentSignature);
                  setCopiedSig(true);
                  setTimeout(() => setCopiedSig(false), 1800);
                }}
                className="cursor-pointer rounded border border-zinc-400 bg-white px-2 py-0.5 text-[10px] font-bold hover:bg-zinc-100"
              >
                {copiedSig ? "Copied" : "Copy"}
              </button>
              <a
                href={`https://solscan.io/tx/${encodeURIComponent(pendingMint.paymentSignature)}`}
                target="_blank"
                rel="noopener noreferrer"
                className="font-sans text-[11px] font-semibold text-blue-700 underline"
              >
                View on Solscan ↗
              </a>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={pending}
                onClick={() => void handleRetrySavedMint()}
                className="cursor-pointer border-2 border-zinc-900 bg-emerald-600 px-3 py-1 text-xs font-black text-white hover:bg-emerald-700 disabled:opacity-50"
              >
                {pending ? "Verifying…" : "Retry Registration (Already Paid — 0 SOL)"}
              </button>
              <button
                type="button"
                disabled={pending}
                onClick={() => {
                  savePendingMint(null);
                  setPendingMint(null);
                }}
                className="cursor-pointer rounded border border-zinc-400 bg-white px-2.5 py-1 text-[11px] font-semibold text-zinc-700 hover:bg-zinc-100"
              >
                Dismiss
              </button>
            </div>
          </div>
        )}

        {/* Collapsible manual signature verification */}
        {authenticated && (
          <div className="mt-2">
            <button
              type="button"
              onClick={() => setShowManualSig((v) => !v)}
              className="cursor-pointer text-[11px] text-zinc-500 underline hover:text-zinc-800"
            >
              {showManualSig
                ? "Hide manual signature recovery"
                : "Already sent 2.00 SOL? Paste signature to finish minting"}
            </button>
            {showManualSig && (
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <input
                  type="text"
                  value={manualSig}
                  onChange={(e) => setManualSig(e.target.value)}
                  placeholder="Paste confirmed Solana tx signature…"
                  className="min-w-[220px] flex-1 rounded border border-zinc-400 bg-white px-2 py-1 font-mono text-[11px] text-zinc-900"
                />
                <button
                  type="button"
                  disabled={pending || !manualSig.trim()}
                  onClick={() => void handleManualVerifySubmit()}
                  className="cursor-pointer rounded border-2 border-zinc-900 bg-white px-3 py-1 text-[11px] font-bold text-zinc-900 hover:bg-zinc-100 disabled:opacity-50"
                >
                  Verify &amp; Register
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
