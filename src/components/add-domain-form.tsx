"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import {
  Connection,
  PublicKey,
  SystemProgram,
  Transaction,
  clusterApiUrl,
} from "@solana/web3.js";
import { useAppAuth } from "@/components/app-auth-context";
import { PrivyConfigPlaceholder } from "@/components/privy-config-placeholder";
import { getPrivyStatus, PRIVY_SERVER_SECRET_MISSING } from "@/lib/privy-status-client";
import { getDomainMintSplitLegs } from "@/lib/domain-mint-payment";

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
  // Aggregate lamports per distinct recipient so the 50% / 30% / 20% split executes atomically in 1 tx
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
  const [pending, setPending] = useState(false);

  if (!privyClientConfigured) {
    return (
      <PrivyConfigPlaceholder
        title="Add domain requires sign-in"
        description="Privy auth is not configured, so new domains cannot be registered from the UI."
      />
    );
  }

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setMsg(null);
    if (!authenticated) {
      void login();
      return;
    }
    if (!host.trim()) {
      return;
    }
    setPending(true);
    try {
      const paymentSignature = await chargeDomainMint();
      if (!paymentSignature) {
        return;
      }

      const token = await getAccessToken();
      if (!token) {
        setMsg("Could not read session.");
        return;
      }
      const res = await fetch("/api/domains", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ hostname: host, paymentSignature }),
      });
      const j = (await res.json().catch(() => null)) as { error?: string; hostname?: string } | null;
      if (!res.ok) {
        if (res.status === 401 && authenticated) {
          const st = await getPrivyStatus();
          if (st && !st.serverSecretConfigured) {
            setMsg(PRIVY_SERVER_SECRET_MISSING);
            return;
          }
        }
        setMsg(j?.error ?? "Could not add domain.");
        return;
      }
      setHost("");
      router.refresh();
      if (j?.hostname) {
        router.push(`/thread/${encodeURIComponent(j.hostname)}`);
      }
    } finally {
      setPending(false);
    }
  }

  async function chargeDomainMint(): Promise<string | null> {
    if (typeof window === "undefined") return null;
    const rpc = process.env.NEXT_PUBLIC_SOLANA_RPC_URL?.trim() || clusterApiUrl("mainnet-beta");
    const connection = new Connection(rpc, "confirmed");

    try {
      // Primary path: Privy embedded or Privy-connected Solana wallet
      if (sendPrivySolanaTransaction && solanaWalletAddress) {
        const from = new PublicKey(solanaWalletAddress);
        const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash(
          "confirmed"
        );
        const tx = buildDomainMintSplitTx(from, blockhash, lastValidBlockHeight);
        const signature = await sendPrivySolanaTransaction(tx, connection);
        await connection.confirmTransaction(
          { signature, blockhash, lastValidBlockHeight },
          "confirmed"
        );
        return signature;
      }

      // Fallback: injected browser Solana wallet (Phantom / Solflare / Backpack)
      const provider = (window as Window & { solana?: SolanaProvider }).solana;
      if (!provider) {
        setMsg(
          "Sign in with a Privy Solana wallet or install Phantom/Solflare to mint a thread + Multi-Splitter pool."
        );
        return null;
      }

      const connected = provider.publicKey
        ? { publicKey: provider.publicKey }
        : await provider.connect();
      const from = connected.publicKey;
      const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash(
        "confirmed"
      );

      const tx = buildDomainMintSplitTx(from, blockhash, lastValidBlockHeight);

      const sent = await provider.signAndSendTransaction(tx, {
        skipPreflight: false,
      });
      await connection.confirmTransaction(
        {
          signature: sent.signature,
          blockhash,
          lastValidBlockHeight,
        },
        "confirmed"
      );
      return sent.signature;
    } catch (e) {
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
          Birth a new comment space + pre-funded prize pool for <strong>.42069 SOL</strong> —{" "}
          <strong>50%</strong> seeds this domain&apos;s prize pool on day 1, <strong>30%</strong>{" "}
          funds Hall of Fame &amp; The OG Collection, and <strong>20%</strong> supports protocol
          treasury.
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
                ? "Charging…"
                : "mint a thread"}
          </button>
        </form>
        {msg ? <p className="mt-2 text-sm text-red-600">{msg}</p> : null}
      </div>
    </section>
  );
}
