"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import {
  Connection,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  clusterApiUrl,
} from "@solana/web3.js";
import { useAppAuth } from "@/components/app-auth-context";
import { PrivyConfigPlaceholder } from "@/components/privy-config-placeholder";
import { getPrivyStatus, PRIVY_SERVER_SECRET_MISSING } from "@/lib/privy-status-client";
import { getDomainMintSplitLegs } from "@/lib/domain-mint-payment";
import { normalizeHostnameInput } from "@/lib/hostname";

const MINT_SIG_STORAGE_PREFIX = "cp_domain_mint_sig:";
const MEMO_PROGRAM_ID = new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");

function storageKeyForHost(normalizedHost: string): string {
  return `${MINT_SIG_STORAGE_PREFIX}${normalizedHost}`;
}

function readSavedSignature(normalizedHost: string): string | null {
  if (typeof window === "undefined") return null;
  try {
    const val = window.sessionStorage.getItem(storageKeyForHost(normalizedHost))?.trim();
    return val || null;
  } catch {
    return null;
  }
}

function saveSignature(normalizedHost: string, signature: string): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.setItem(storageKeyForHost(normalizedHost), signature);
  } catch {
    // Ignore storage quota / privacy mode errors
  }
}

function clearSavedSignature(normalizedHost: string): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.removeItem(storageKeyForHost(normalizedHost));
  } catch {
    // Ignore storage errors
  }
}

function buildDomainMintSplitTx(
  from: PublicKey,
  blockhash: string,
  lastValidBlockHeight: number,
  normalizedHost: string
): Transaction {
  const tx = new Transaction({
    feePayer: from,
    blockhash,
    lastValidBlockHeight,
  });
  // Bind payment on-chain to the exact normalized hostname
  tx.add(
    new TransactionInstruction({
      programId: MEMO_PROGRAM_ID,
      keys: [{ pubkey: from, isSigner: true, isWritable: false }],
      data: Buffer.from(`comment-protocol:domain-mint:${normalizedHost}`, "utf8"),
    })
  );
  // Aggregate lamports per distinct recipient so the 50% / 50% split executes atomically in 1 tx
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

export function AddDomainForm() {
  const {
    ready,
    authenticated,
    login,
    getAccessToken,
    privyClientConfigured,
    solanaWalletAddress,
    sendPrivySolanaTransaction,
  } = useAppAuth();
  const router = useRouter();
  const [host, setHost] = useState("");
  const [msg, setMsg] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [pendingPayment, setPendingPayment] = useState<{
    hostname: string;
    signature: string;
  } | null>(null);
  const [copiedSig, setCopiedSig] = useState(false);

  // Restore any persisted paid signature if the user enters a hostname with an uncompleted registration
  useEffect(() => {
    const normalized = normalizeHostnameInput(host);
    if (!normalized) return;
    const saved = readSavedSignature(normalized);
    if (saved) {
      setPendingPayment((prev) =>
        prev?.hostname === normalized && prev.signature === saved
          ? prev
          : { hostname: normalized, signature: saved }
      );
    }
  }, [host]);

  if (!privyClientConfigured) {
    return (
      <PrivyConfigPlaceholder
        title="Add domain requires sign-in"
        description="Privy auth is not configured, so new domains cannot be registered from the UI."
      />
    );
  }

  async function submitDomainRegistration(
    normalizedHost: string,
    paymentSignature: string,
    token: string
  ): Promise<boolean> {
    setStatusMsg("Registering domain and verifying finalized payment…");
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
      hostname?: string;
    } | null;
    if (!res.ok) {
      setStatusMsg(null);
      if (res.status === 401 && authenticated) {
        const st = await getPrivyStatus();
        if (st && !st.serverSecretConfigured) {
          setMsg(PRIVY_SERVER_SECRET_MISSING);
          return false;
        }
      }
      setMsg(
        j?.error ??
          "Could not complete domain registration yet. Your payment signature is saved below so you can retry without paying again."
      );
      return false;
    }

    clearSavedSignature(normalizedHost);
    setPendingPayment(null);
    setStatusMsg(null);
    setMsg(null);
    setHost("");
    router.refresh();
    if (j?.hostname) {
      router.push(`/thread/${encodeURIComponent(j.hostname)}`);
    }
    return true;
  }

  async function handleRetryRegistration() {
    if (!pendingPayment || pending) return;
    setMsg(null);
    setStatusMsg(null);
    if (!authenticated) {
      void login();
      return;
    }
    setPending(true);
    try {
      const token = await getAccessToken();
      if (!token) {
        setMsg("Could not read your session. Please sign in again and retry.");
        return;
      }
      await submitDomainRegistration(
        pendingPayment.hostname,
        pendingPayment.signature,
        token
      );
    } finally {
      setPending(false);
    }
  }

  async function ensureVerifiedSolanaWallet(
    token: string
  ): Promise<{ signerMode: "privy" | "injected"; payerAddress: string } | null> {
    // 1. Check currently verified account wallet on the server
    const prefRes = await fetch("/api/me/payout-preference", {
      headers: { Authorization: `Bearer ${token}` },
      cache: "no-store",
    });
    if (!prefRes.ok) {
      if (prefRes.status === 401) {
        const st = await getPrivyStatus();
        if (st && !st.serverSecretConfigured) {
          setMsg(PRIVY_SERVER_SECRET_MISSING);
          return null;
        }
        setMsg("Your session expired. Please sign in again before minting.");
        return null;
      }
      setMsg("Could not verify your account wallet status. Please try again.");
      return null;
    }

    const pref = (await prefRes.json().catch(() => null)) as {
      walletAddress?: string | null;
    } | null;
    let verifiedWallet = pref?.walletAddress?.trim() || null;

    // 2. Determine connected signer wallet (prefer Privy Solana wallet)
    if (sendPrivySolanaTransaction && solanaWalletAddress) {
      if (!verifiedWallet) {
        // Attempt to verify and link the Privy Solana wallet before charging 4.20 SOL
        const linkRes = await fetch("/api/me/payout-preference", {
          method: "PATCH",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ walletAddress: solanaWalletAddress }),
        });
        if (!linkRes.ok) {
          const linkErr = (await linkRes.json().catch(() => null)) as {
            error?: string;
          } | null;
          setMsg(
            linkErr?.error ??
              "Please link and verify your Solana wallet in your Privy account before minting a domain."
          );
          return null;
        }
        verifiedWallet = solanaWalletAddress;
      } else if (verifiedWallet !== solanaWalletAddress) {
        setMsg(
          `Your active Privy Solana wallet does not match your account's verified wallet (${verifiedWallet.slice(0, 6)}…${verifiedWallet.slice(-4)}). Switch to your verified wallet before minting.`
        );
        return null;
      }
      return { signerMode: "privy", payerAddress: solanaWalletAddress };
    }

    // Fallback: injected browser wallet must match an already verified account wallet
    const provider =
      typeof window !== "undefined"
        ? (window as Window & { solana?: SolanaProvider }).solana
        : undefined;
    if (!provider) {
      setMsg(
        "Connect and verify a Solana wallet via Privy (or Phantom/Solflare linked to Privy) before minting a domain."
      );
      return null;
    }
    if (!verifiedWallet) {
      setMsg(
        "Link and verify your Solana wallet through Privy before minting a domain (payment must come from your verified wallet)."
      );
      return null;
    }

    const connected = provider.publicKey
      ? { publicKey: provider.publicKey }
      : await provider.connect();
    const injectedAddress = connected.publicKey.toBase58();
    if (injectedAddress !== verifiedWallet) {
      setMsg(
        `Your connected browser Solana wallet does not match your account's verified wallet (${verifiedWallet.slice(0, 6)}…${verifiedWallet.slice(-4)}). Connect the verified wallet before paying.`
      );
      return null;
    }

    return { signerMode: "injected", payerAddress: injectedAddress };
  }

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setMsg(null);
    setStatusMsg(null);

    if (!authenticated) {
      void login();
      return;
    }

    // 1. Pre-validate hostname format BEFORE prompting any payment
    const normalizedHost = normalizeHostnameInput(host);
    if (!normalizedHost) {
      setMsg("Enter a valid domain name (e.g. example.com).");
      return;
    }

    // If a paid signature already exists for this hostname, retry registration without charging again
    const existingSavedSig =
      pendingPayment?.hostname === normalizedHost
        ? pendingPayment.signature
        : readSavedSignature(normalizedHost);
    if (existingSavedSig) {
      setPendingPayment({ hostname: normalizedHost, signature: existingSavedSig });
      setMsg(
        "You already have a submitted 4.20 SOL payment for this domain. Use 'Retry Registration (Already Paid)' below so you are not charged twice."
      );
      return;
    }

    setPending(true);
    try {
      // 2. Pre-validate signed-in session token BEFORE payment
      setStatusMsg("Checking session, domain availability, and verified wallet…");
      const token = await getAccessToken();
      if (!token) {
        setStatusMsg(null);
        setMsg("Could not read your session. Please sign in again.");
        return;
      }

      // 3. Pre-validate domain availability BEFORE payment
      const existsRes = await fetch(
        `/api/domains/${encodeURIComponent(normalizedHost)}/comments`,
        { cache: "no-store" }
      );
      if (existsRes.ok) {
        setStatusMsg(null);
        setMsg(`${normalizedHost} already exists. You can open its thread directly.`);
        return;
      }
      if (existsRes.status !== 404) {
        setStatusMsg(null);
        setMsg("Could not verify domain availability right now. Please try again.");
        return;
      }

      // 4. Pre-validate connected & verified Solana wallet BEFORE payment
      const signer = await ensureVerifiedSolanaWallet(token);
      if (!signer) {
        setStatusMsg(null);
        return;
      }

      // 5. Broadcast 4.20 SOL transfer, persist signature immediately, wait for finalized confirmation
      const paymentSignature = await chargeDomainMint(
        normalizedHost,
        signer.signerMode,
        signer.payerAddress
      );
      if (!paymentSignature) {
        setStatusMsg(null);
        return;
      }

      // Refresh token in case finalized confirmation took ~15s
      const freshToken = (await getAccessToken().catch(() => null)) || token;
      await submitDomainRegistration(normalizedHost, paymentSignature, freshToken);
    } finally {
      setPending(false);
    }
  }

  async function chargeDomainMint(
    normalizedHost: string,
    signerMode: "privy" | "injected",
    payerAddress: string
  ): Promise<string | null> {
    if (typeof window === "undefined") return null;
    const rpc =
      process.env.NEXT_PUBLIC_SOLANA_RPC_URL?.trim() || clusterApiUrl("mainnet-beta");
    const connection = new Connection(rpc, "finalized");

    let broadcastSig: string | null = null;
    try {
      setStatusMsg("Waiting for wallet approval for 4.20 SOL mint transfer…");
      const from = new PublicKey(payerAddress);
      const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash(
        "finalized"
      );
      const tx = buildDomainMintSplitTx(
        from,
        blockhash,
        lastValidBlockHeight,
        normalizedHost
      );

      if (signerMode === "privy" && sendPrivySolanaTransaction) {
        broadcastSig = await sendPrivySolanaTransaction(tx, connection);
      } else {
        const provider = (window as Window & { solana?: SolanaProvider }).solana;
        if (!provider) {
          setMsg("Solana wallet provider is no longer available.");
          return null;
        }
        const sent = await provider.signAndSendTransaction(tx, {
          skipPreflight: false,
        });
        broadcastSig = sent.signature;
      }

      // Persist signature immediately after broadcast so user never loses proof of payment
      saveSignature(normalizedHost, broadcastSig);
      setPendingPayment({ hostname: normalizedHost, signature: broadcastSig });

      setStatusMsg(
        "Payment sent! Waiting for Solana finalized confirmation (may take ~15s)…"
      );
      await connection.confirmTransaction(
        { signature: broadcastSig, blockhash, lastValidBlockHeight },
        "finalized"
      );
      return broadcastSig;
    } catch (e) {
      if (broadcastSig) {
        setMsg(
          "Payment was broadcast, but confirmation timed out or hit an RPC error. Your signature is saved below — wait a few seconds and click 'Retry Registration (Already Paid)'."
        );
        return null;
      }
      const m = e instanceof Error ? e.message : "Payment cancelled or failed.";
      setMsg(m);
      return null;
    }
  }

  return (
    <section id="add-domain" className="space-y-2">
      <div className="card add-domain-card-compact">
        <p className="info-text font-semibold text-zinc-900 add-domain-title-inline">
          Start a Discussion: Add a Prize Pool to any Domain
        </p>
        <p className="info-text-secondary !mt-2 !text-zinc-600">
          Birth a new comment space + pre-funded prize pool for <strong>4.20 SOL</strong> —{" "}
          <strong>50% (2.10 SOL)</strong> immediately seeds this domain&apos;s prize pool on day 1
          and <strong>50% (2.10 SOL)</strong> supports Comment Protocol treasury.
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
            disabled={pending || !ready || (authenticated && !host.trim())}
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
          <p className="mt-2 text-sm font-medium text-emerald-700">{statusMsg}</p>
        ) : null}
        {msg ? <p className="mt-2 text-sm text-red-600">{msg}</p> : null}
        {pendingPayment ? (
          <div className="mt-3 rounded border-2 border-amber-600 bg-amber-50 p-3 text-xs text-zinc-900">
            <p className="font-bold text-amber-900">
              Pending paid registration for{" "}
              <span className="font-mono">{pendingPayment.hostname}</span>
            </p>
            <p className="mt-1 text-zinc-700">
              Payment signature (saved so you won&apos;t be charged twice):
            </p>
            <code className="mt-1 block break-all rounded bg-white p-1.5 font-mono text-[11px] text-zinc-900">
              {pendingPayment.signature}
            </code>
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={pending}
                onClick={() => void handleRetryRegistration()}
                className="cursor-pointer rounded border-2 border-zinc-900 bg-emerald-600 px-3 py-1 font-bold text-white hover:bg-emerald-700 disabled:opacity-50"
              >
                {pending ? "Retrying…" : "Retry Registration (Already Paid)"}
              </button>
              <button
                type="button"
                onClick={() => {
                  void navigator.clipboard
                    ?.writeText(pendingPayment.signature)
                    .then(() => {
                      setCopiedSig(true);
                      setTimeout(() => setCopiedSig(false), 2000);
                    });
                }}
                className="cursor-pointer rounded border border-zinc-900 bg-white px-2.5 py-1 font-bold text-zinc-900 hover:bg-zinc-100"
              >
                {copiedSig ? "Copied!" : "Copy Signature"}
              </button>
              <button
                type="button"
                disabled={pending}
                onClick={() => {
                  clearSavedSignature(pendingPayment.hostname);
                  setPendingPayment(null);
                  setMsg(null);
                }}
                className="cursor-pointer rounded border border-zinc-400 bg-white px-2.5 py-1 text-zinc-700 hover:bg-zinc-100"
              >
                Dismiss
              </button>
            </div>
          </div>
        ) : null}
      </div>
    </section>
  );
}
