"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { useAppAuth } from "@/components/app-auth-context";
import { useCopyFeedback } from "@/lib/clipboard";
import { formatMicroUsdc, shortAddr } from "@/lib/format";
import {
  POH_COMMENT_THRESHOLD,
  base58ToBytes32,
  decodeReputationLeafV1,
  isNonZeroBytes32,
  verifyReputationLeafProofAsync,
  yyyymmddToEpochDate,
  type ReputationLeafV1,
} from "@/lib/protocol/reputation-leaf";
import {
  getBrowserSolanaRpcUrl,
  waitForSolanaTxStatus,
} from "@/lib/solana-client-rpc";
import { getInjectedSolanaProvider } from "@/lib/wallet-usdc";

/** Strict Base58 validation for Solana transaction signatures (64-byte Ed25519 sigs -> 86-88 chars). */
const SOLANA_TX_SIG_RE = /^[1-9A-HJ-NP-Za-km-z]{64,96}$/;
/** Strict 43-character Base64URL validation for Arweave transaction IDs. */
const ARWEAVE_TX_ID_RE = /^[A-Za-z0-9_-]{43}$/;
/** Strict Base58 validation for Solana public keys / PDAs. */
const SOLANA_PUBKEY_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export type ReputationSnapshotCardProps = {
  wallet: string;
  isOwner?: boolean;
  onChainProfileExists?: boolean;
};

type SnapshotSummaryPayload = {
  id: string;
  epochDate: string;
  epochYyyymmdd: number;
  reputationRoot: string;
  leafCount: number;
  totalKarma: string;
  totalReputationMicroUsdc: string;
  manifestCid: string | null;
  manifestCidHash: string | null;
  arweaveTxId: string | null;
  arweaveUrl: string | null;
  solanaTxSig: string | null;
  solscanUrl: string | null;
  solanaSlot: string | null;
  onChainSnapshotPda: string | null;
  status: string;
  createdAt: string;
};

type SnapshotEntryPayload = {
  walletAddress: string;
  ethWalletAddress: string | null;
  username: string | null;
  karma: string;
  protocolReputationScore: number;
  reputationMicroUsdc: string;
  reputationUsdc: number;
  commentCount: number;
  upvotesReceived: number;
  downvotesReceived: number;
  streakDays: number;
  flags: number;
  humanityVerified: boolean;
  gitcoinVerified: boolean;
  og69Verified: boolean;
  pohEligible: boolean;
  leafIndex: number;
  leafHex: string;
  leafHash: string;
  merkleProof: string[];
  syncedToPdaTxSig: string | null;
  syncedAt: string | null;
};

type WalletReputationProofPayload = {
  wallet: string;
  epochDate: string;
  epochYyyymmdd: number;
  reputationRoot: string;
  leafCount: number;
  leafIndex: number;
  leafHex: string;
  leafHash: string;
  merkleProof: string[];
  arweaveTxId: string | null;
  solanaTxSig: string | null;
  onChainSnapshotPda: string | null;
  snapshot: SnapshotSummaryPayload;
  entry: SnapshotEntryPayload;
  syncedToPdaTxSig: string | null;
  syncedAt: string | null;
};

type SyncPdaPreparedResponse = {
  transaction: string;
  snapshotPda: string;
  userProfilePda: string;
  epochDate: string;
  epochYyyymmdd: number;
  reputationRoot: string;
  leafHash: string;
  leafIndex: number;
  profileExistsOnChain: boolean;
  snapshotExistsOnChain: boolean;
  error?: string;
};

type ClientVerificationOutcome = {
  valid: boolean;
  leafHashHex: string;
  decoded: ReputationLeafV1 | null;
  reason?: string;
};

type LoadState =
  | { kind: "empty"; wallet: string }
  | { kind: "error"; wallet: string; message: string }
  | {
      kind: "ready";
      wallet: string;
      proof: WalletReputationProofPayload;
      verification: ClientVerificationOutcome;
    };

function isValidSolanaWalletClient(raw: string): boolean {
  const trimmed = raw.trim();
  if (!SOLANA_PUBKEY_RE.test(trimmed)) return false;
  try {
    const bytes = base58ToBytes32(trimmed);
    return isNonZeroBytes32(bytes);
  } catch {
    return false;
  }
}

function validateSolanaTxSig(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return SOLANA_TX_SIG_RE.test(trimmed) ? trimmed : null;
}

function validateArweaveTxId(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return ARWEAVE_TX_ID_RE.test(trimmed) ? trimmed : null;
}

function formatSignedBigInt(value: bigint): string {
  const neg = value < BigInt(0);
  const absStr = (neg ? -value : value).toString();
  const withCommas = absStr.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return neg ? `-${withCommas}` : withCommas;
}

async function verifyProofInBrowser(
  data: WalletReputationProofPayload,
  expectedWallet: string
): Promise<ClientVerificationOutcome> {
  const entry = data.entry;
  const snapshot = data.snapshot;

  if (!entry || !snapshot || typeof entry.leafHex !== "string") {
    return {
      valid: false,
      leafHashHex: "",
      decoded: null,
      reason: "Malformed snapshot proof payload returned by API.",
    };
  }

  const base = await verifyReputationLeafProofAsync(
    entry.leafHex,
    entry.leafIndex,
    entry.merkleProof,
    snapshot.reputationRoot
  );

  let decoded: ReputationLeafV1 | null = base.decoded;
  if (!decoded && entry.leafHex) {
    try {
      decoded = decodeReputationLeafV1(entry.leafHex);
    } catch {
      decoded = null;
    }
  }

  if (!base.valid) {
    return {
      valid: false,
      leafHashHex: base.leafHashHex,
      decoded,
      reason: base.reason || "Computed Merkle root does not match reputationRoot.",
    };
  }

  if (!decoded) {
    return {
      valid: false,
      leafHashHex: base.leafHashHex,
      decoded: null,
      reason: "Could not decode canonical 77-byte REPUTATION_LEAF_V1 payload.",
    };
  }

  if (decoded.wallet !== expectedWallet) {
    return {
      valid: false,
      leafHashHex: base.leafHashHex,
      decoded,
      reason: "Verified leaf wallet does not match this profile wallet.",
    };
  }

  if (decoded.epochYyyymmdd !== snapshot.epochYyyymmdd) {
    return {
      valid: false,
      leafHashHex: base.leafHashHex,
      decoded,
      reason: "Verified leaf epoch does not match snapshot epoch.",
    };
  }

  if (
    entry.leafHash &&
    base.leafHashHex.toLowerCase() !== entry.leafHash.trim().toLowerCase()
  ) {
    return {
      valid: false,
      leafHashHex: base.leafHashHex,
      decoded,
      reason: "Locally computed leaf hash does not match reported leafHash.",
    };
  }

  return {
    valid: true,
    leafHashHex: base.leafHashHex,
    decoded,
  };
}

type OwnerPdaSyncControlsProps = {
  wallet: string;
  epochDate: string;
  onChainSnapshotPda: string | null;
  onChainProfileExists?: boolean;
  existingSyncedTxSig: string | null;
  onSyncedTxSig: (sig: string) => void;
};

/**
 * Isolated owner-only PDA sync bar so `useAppAuth()` (Privy bridge) is only mounted
 * when `isOwner` is true, matching `profile/page.tsx` and `usdc-wallets-panel.tsx`.
 */
function OwnerPdaSyncControls({
  wallet,
  epochDate,
  onChainSnapshotPda,
  onChainProfileExists,
  existingSyncedTxSig,
  onSyncedTxSig,
}: OwnerPdaSyncControlsProps) {
  const {
    ready,
    authenticated,
    privyClientConfigured,
    getAccessToken,
    linkWallet,
    solanaWalletAddress,
    isExternalSolanaWallet,
    sendPrivySolanaTransaction,
  } = useAppAuth();

  const [syncing, setSyncing] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [noticeMsg, setNoticeMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [needsWalletConnect, setNeedsWalletConnect] = useState(false);

  const requestPreparedSyncTx = useCallback(
    async (feePayer: string, token: string | null) => {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
      };
      if (token) {
        headers.Authorization = `Bearer ${token}`;
      }
      const res = await fetch("/api/v1/reputation/sync-pda", {
        method: "POST",
        headers,
        body: JSON.stringify({
          wallet,
          epochDate,
          feePayer,
        }),
      });
      const json = (await res.json().catch(() => null)) as
        | SyncPdaPreparedResponse
        | { error?: string }
        | null;
      if (!res.ok) {
        throw new Error(
          json?.error || `Could not prepare Solana PDA sync (${res.status}).`
        );
      }
      if (!json || !("transaction" in json)) {
        throw new Error("Unexpected response from /api/v1/reputation/sync-pda.");
      }
      return json;
    },
    [wallet, epochDate]
  );

  const handleSyncToPda = useCallback(async () => {
    if (syncing) return;
    setSyncing(true);
    setStatusMsg(null);
    setNoticeMsg(null);
    setErrorMsg(null);
    setNeedsWalletConnect(false);

    try {
      let token: string | null = null;
      if (ready && privyClientConfigured && authenticated) {
        try {
          token = await getAccessToken();
        } catch {
          token = null;
        }
      }

      const injectedSol = getInjectedSolanaProvider();
      const injectedPubkey =
        injectedSol?.publicKey?.toBase58?.() ??
        injectedSol?.publicKey?.toString?.() ??
        null;
      const useExternalPrivy = Boolean(
        sendPrivySolanaTransaction && solanaWalletAddress && isExternalSolanaWallet
      );
      const initialFeePayer =
        (useExternalPrivy ? solanaWalletAddress : null) ||
        injectedPubkey ||
        solanaWalletAddress ||
        wallet;

      setStatusMsg("Preparing verified snapshot sync transaction…");
      let prepared = await requestPreparedSyncTx(initialFeePayer, token);

      if (!prepared.snapshotExistsOnChain) {
        setStatusMsg(null);
        setNoticeMsg(
          `On-chain ReputationSnapshot PDA (${shortAddr(prepared.snapshotPda)}) is not recorded on Solana yet — the upgraded comment-protocol program must be activated first. Your reputation snapshot is already permanently anchored via Solana SPL Memo v2 & Arweave.`
        );
        return;
      }

      if (!prepared.profileExistsOnChain) {
        setStatusMsg(null);
        setNoticeMsg(
          `Your on-chain UserProfile PDA (${shortAddr(prepared.userProfilePda)}) is not initialized yet. Activate your on-chain UserProfile PDA first before syncing your verified snapshot score.`
        );
        return;
      }

      const { Connection, Transaction } = await import("@solana/web3.js");
      const connection = new Connection(getBrowserSolanaRpcUrl(), "confirmed");

      let sig: string;
      if (sendPrivySolanaTransaction && solanaWalletAddress && isExternalSolanaWallet) {
        if (solanaWalletAddress !== initialFeePayer) {
          prepared = await requestPreparedSyncTx(solanaWalletAddress, token);
        }
        const rawBytes = Uint8Array.from(atob(prepared.transaction), (c) =>
          c.charCodeAt(0)
        );
        const tx = Transaction.from(rawBytes);
        setStatusMsg("Approve the Solana PDA sync transaction in your wallet…");
        sig = await sendPrivySolanaTransaction(tx, connection);
      } else if (injectedSol) {
        let signerPubkey = injectedPubkey;
        if (!signerPubkey) {
          setStatusMsg("Connect your Solana wallet to sign the PDA sync…");
          const connected = await injectedSol.connect();
          signerPubkey =
            connected?.publicKey?.toBase58?.() ??
            connected?.publicKey?.toString?.() ??
            injectedSol.publicKey?.toBase58?.() ??
            injectedSol.publicKey?.toString?.() ??
            null;
        }
        if (!signerPubkey) {
          throw new Error("Could not read public key from your Solana wallet.");
        }
        if (signerPubkey !== initialFeePayer) {
          prepared = await requestPreparedSyncTx(signerPubkey, token);
        }
        const rawBytes = Uint8Array.from(atob(prepared.transaction), (c) =>
          c.charCodeAt(0)
        );
        const tx = Transaction.from(rawBytes);
        setStatusMsg("Approve the Solana PDA sync transaction in your wallet…");
        const sent = await injectedSol.signAndSendTransaction(tx);
        sig = typeof sent === "string" ? sent : sent.signature;
      } else if (sendPrivySolanaTransaction && solanaWalletAddress) {
        if (solanaWalletAddress !== initialFeePayer) {
          prepared = await requestPreparedSyncTx(solanaWalletAddress, token);
        }
        const rawBytes = Uint8Array.from(atob(prepared.transaction), (c) =>
          c.charCodeAt(0)
        );
        const tx = Transaction.from(rawBytes);
        setStatusMsg("Approve the Solana PDA sync transaction in your Privy wallet…");
        sig = await sendPrivySolanaTransaction(tx, connection);
      } else {
        setStatusMsg(null);
        setNeedsWalletConnect(true);
        setNoticeMsg(
          `Unsigned sync transaction is ready for UserProfile PDA ${shortAddr(prepared.userProfilePda)}. Connect a Solana wallet (Privy or Phantom/Solflare) to sign and submit it on-chain.`
        );
        return;
      }

      setStatusMsg("Confirming Solana PDA sync on-chain…");
      await waitForSolanaTxStatus(connection, sig, "confirmed", 60_000);

      onSyncedTxSig(sig);
      setStatusMsg("Score synced to your Solana UserProfile PDA!");
    } catch (err) {
      setStatusMsg(null);
      setErrorMsg(
        err instanceof Error
          ? err.message
          : "Failed to sync snapshot score to Solana PDA."
      );
    } finally {
      setSyncing(false);
    }
  }, [
    syncing,
    ready,
    privyClientConfigured,
    authenticated,
    getAccessToken,
    solanaWalletAddress,
    isExternalSolanaWallet,
    wallet,
    requestPreparedSyncTx,
    sendPrivySolanaTransaction,
    onSyncedTxSig,
  ]);

  const validPda =
    onChainSnapshotPda && SOLANA_PUBKEY_RE.test(onChainSnapshotPda.trim())
      ? onChainSnapshotPda.trim()
      : null;

  return (
    <div className="mt-4 space-y-2 border-t border-zinc-200 pt-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="space-y-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-bold text-zinc-800">
              Solana UserProfile PDA Sync
            </span>
            {validPda ? (
              <span className="inline-flex items-center rounded-full border border-emerald-300 bg-emerald-50 px-2 py-0.5 text-[10px] font-bold text-emerald-800">
                Snapshot PDA Ready ({shortAddr(validPda, 6, 4)})
              </span>
            ) : (
              <span className="inline-flex items-center rounded-full border border-zinc-300 bg-zinc-50 px-2 py-0.5 text-[10px] font-semibold text-zinc-600">
                Memo + Arweave Anchored
              </span>
            )}
          </div>
          <p className="text-[11px] text-zinc-500">
            {onChainProfileExists === false
              ? "Requires an initialized on-chain UserProfile PDA and upgraded program."
              : "Permissionlessly write your verified 77-byte snapshot proof into your on-chain UserProfile PDA."}
          </p>
        </div>

        <button
          type="button"
          disabled={syncing}
          onClick={() => void handleSyncToPda()}
          className="cursor-pointer border-2 border-zinc-900 bg-zinc-900 px-3 py-1.5 text-xs font-black text-white shadow-[2px_2px_0_#18181b] hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {syncing
            ? "Syncing…"
            : existingSyncedTxSig
              ? "Re-sync Score to Solana PDA"
              : "Sync Score to Solana PDA"}
        </button>
      </div>

      {statusMsg ? (
        <p className="rounded border border-emerald-300 bg-emerald-50 px-2.5 py-1.5 text-xs font-semibold text-emerald-900">
          {statusMsg}
        </p>
      ) : null}

      {noticeMsg ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded border border-amber-300 bg-amber-50 px-2.5 py-1.5 text-xs text-amber-900">
          <span>{noticeMsg}</span>
          {needsWalletConnect && privyClientConfigured ? (
            <button
              type="button"
              onClick={() => linkWallet()}
              className="cursor-pointer border-2 border-zinc-900 bg-white px-2.5 py-1 text-[11px] font-bold text-zinc-900 hover:bg-zinc-100"
            >
              + Connect Solana Wallet
            </button>
          ) : null}
        </div>
      ) : null}

      {errorMsg ? (
        <p className="rounded border border-red-300 bg-red-50 px-2.5 py-1.5 text-xs font-semibold text-red-800">
          {errorMsg}
        </p>
      ) : null}
    </div>
  );
}

export function ReputationSnapshotCard({
  wallet,
  isOwner = false,
  onChainProfileExists,
}: ReputationSnapshotCardProps) {
  const trimmedWallet = wallet.trim();
  const isSolanaWallet = useMemo(
    () => isValidSolanaWalletClient(trimmedWallet),
    [trimmedWallet]
  );

  const [loadState, setLoadState] = useState<LoadState | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const [sessionSyncedTx, setSessionSyncedTx] = useState<{
    wallet: string;
    sig: string;
  } | null>(null);
  const { copiedKey, copyText } = useCopyFeedback(1800);

  useEffect(() => {
    if (!isSolanaWallet) return;

    const controller = new AbortController();
    let active = true;

    void (async () => {
      try {
        const res = await fetch(
          `/api/v1/reputation/${encodeURIComponent(trimmedWallet)}/proof`,
          {
            method: "GET",
            cache: "no-store",
            signal: controller.signal,
          }
        );
        if (!active) return;

        if (res.status === 404) {
          setLoadState({ kind: "empty", wallet: trimmedWallet });
          return;
        }

        if (!res.ok) {
          const errBody = (await res.json().catch(() => null)) as {
            error?: string;
          } | null;
          if (!active) return;
          setLoadState({
            kind: "error",
            wallet: trimmedWallet,
            message:
              errBody?.error ||
              `Could not load reputation snapshot proof (${res.status}).`,
          });
          return;
        }

        const data = (await res.json()) as WalletReputationProofPayload;
        const verification = await verifyProofInBrowser(data, trimmedWallet);
        if (!active) return;

        setLoadState({
          kind: "ready",
          wallet: trimmedWallet,
          proof: data,
          verification,
        });
      } catch (err) {
        if (
          !active ||
          (err instanceof DOMException && err.name === "AbortError")
        ) {
          return;
        }
        setLoadState({
          kind: "error",
          wallet: trimmedWallet,
          message: "Network error loading on-chain reputation snapshot.",
        });
      }
    })();

    return () => {
      active = false;
      controller.abort();
    };
  }, [isSolanaWallet, trimmedWallet, reloadTick]);

  const handleRetry = useCallback(() => {
    setLoadState(null);
    setReloadTick((t) => t + 1);
  }, []);

  if (!isSolanaWallet) {
    return (
      <section className="card border-2 border-zinc-900 bg-white p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-black uppercase tracking-wider text-zinc-900">
              On-Chain Reputation Snapshot
            </h2>
            <p className="mt-0.5 text-xs text-zinc-500">
              Daily RFC-6962 Merkle snapshots anchor Solana wallets to Solana
              Memo &amp; Arweave at 07:55 UTC.
            </p>
          </div>
          <span className="inline-flex items-center rounded-full border border-zinc-300 bg-zinc-50 px-2.5 py-0.5 text-[11px] font-bold text-zinc-700">
            Solana Wallet Required
          </span>
        </div>
        <p className="mt-3 rounded border border-zinc-200 bg-zinc-50 px-3 py-2 text-xs text-zinc-700">
          This passport address is not a Solana public key. Link or view a
          Solana wallet to inspect its locally verified daily snapshot proof.
        </p>
      </section>
    );
  }

  const isLoading = loadState === null || loadState.wallet !== trimmedWallet;

  if (isLoading) {
    return (
      <section className="card border-2 border-zinc-900 bg-white p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-black uppercase tracking-wider text-zinc-900">
              On-Chain Reputation Snapshot
            </h2>
            <p className="mt-0.5 text-xs text-zinc-500">
              Fetching daily Merkle proof &amp; running in-browser WebCrypto
              SHA-256 verification…
            </p>
          </div>
          <span className="inline-flex items-center rounded-full border border-zinc-300 bg-zinc-50 px-2.5 py-0.5 text-[11px] font-semibold text-zinc-600">
            Verifying…
          </span>
        </div>
      </section>
    );
  }

  if (loadState.kind === "empty") {
    return (
      <section className="card border-2 border-zinc-900 bg-white p-5">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <h2 className="text-sm font-black uppercase tracking-wider text-zinc-900">
              On-Chain Reputation Snapshot
            </h2>
            <p className="mt-0.5 text-xs text-zinc-500">
              Daily cross-ecosystem Merkle attestation (Comment Protocol +
              TopNews) anchored on Solana &amp; Arweave.
            </p>
          </div>
          <span className="inline-flex items-center gap-1 rounded-full border border-blue-300 bg-blue-50 px-2.5 py-0.5 text-xs font-bold text-blue-800">
            ⏰ Next daily snapshot at 07:55 UTC
          </span>
        </div>
        <p className="mt-3 rounded border border-zinc-200 bg-zinc-50 px-3 py-2 text-xs text-zinc-700">
          No daily reputation snapshot has been anchored for this wallet yet.
          Your canonical 77-byte reputation leaf will be included automatically in
          the next daily snapshot at <strong>07:55 UTC</strong>.
        </p>
      </section>
    );
  }

  if (loadState.kind === "error") {
    return (
      <section className="card border-2 border-zinc-900 bg-white p-5 space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-black uppercase tracking-wider text-zinc-900">
            On-Chain Reputation Snapshot
          </h2>
          <button
            type="button"
            onClick={handleRetry}
            className="cursor-pointer border-2 border-zinc-900 bg-white px-2.5 py-1 text-xs font-bold text-zinc-900 hover:bg-zinc-100"
          >
            Retry
          </button>
        </div>
        <p className="rounded border border-red-200 bg-red-50 px-3 py-2 text-xs font-semibold text-red-800">
          {loadState.message}
        </p>
      </section>
    );
  }

  const { proof, verification } = loadState;
  const { snapshot, entry } = proof;
  const decoded = verification.decoded;

  const displayLeafHash = verification.leafHashHex || entry.leafHash;
  const displayEpoch = decoded
    ? yyyymmddToEpochDate(decoded.epochYyyymmdd)
    : snapshot.epochDate;

  const validSolanaTxSig = validateSolanaTxSig(snapshot.solanaTxSig);
  const validArweaveTxId = validateArweaveTxId(snapshot.arweaveTxId);
  const effectiveSyncedTxSig = validateSolanaTxSig(
    (sessionSyncedTx?.wallet === trimmedWallet ? sessionSyncedTx.sig : null) ??
      entry.syncedToPdaTxSig ??
      proof.syncedToPdaTxSig
  );

  return (
    <section className="card border-2 border-zinc-900 bg-white p-5">
      {/* Header & Local Verification Badge */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-sm font-black uppercase tracking-wider text-zinc-900">
            On-Chain Reputation Snapshot
          </h2>
          <p className="mt-0.5 text-xs text-zinc-500">
            Verified directly in your browser via WebCrypto SHA-256 RFC-6962
            Merkle proof against the anchored root.
          </p>
        </div>

        {verification.valid ? (
          <span className="inline-flex items-center gap-1 rounded-full border border-emerald-400 bg-emerald-50 px-2.5 py-1 text-xs font-bold text-emerald-800">
            ✓ Verified Locally
          </span>
        ) : (
          <span className="inline-flex items-center gap-1 rounded-full border border-red-400 bg-red-50 px-2.5 py-1 text-xs font-bold text-red-800">
            ⚠ Proof Mismatch
          </span>
        )}
      </div>

      {/* Warning banner if local cryptographic verification fails */}
      {!verification.valid ? (
        <div className="mt-3 rounded border-2 border-red-400 bg-red-50 px-3 py-2 text-xs font-semibold text-red-900">
          ⚠ Local SHA-256 RFC-6962 verification failed:{" "}
          {verification.reason || "Merkle proof did not match anchored root."}
        </div>
      ) : null}

      {/* Decoded Leaf Flag Pills & Leaf Position Metadata */}
      <div className="mt-3 flex flex-wrap items-center gap-2 text-[11px]">
        <span className="rounded-full border border-zinc-300 bg-zinc-50 px-2 py-0.5 font-mono font-semibold text-zinc-700">
          Leaf #{entry.leafIndex} / {snapshot.leafCount.toLocaleString("en-US")}
        </span>
        <span className="rounded-full border border-zinc-300 bg-zinc-50 px-2 py-0.5 font-mono text-zinc-600">
          Depth {entry.merkleProof.length} · 77B V1
        </span>
        {decoded?.humanityVerified ? (
          <span className="inline-flex items-center gap-1 rounded-full border border-emerald-400 bg-emerald-50 px-2 py-0.5 font-bold text-emerald-800">
            ✓ 🖐️ Humanity
          </span>
        ) : null}
        {decoded?.gitcoinVerified ? (
          <span className="inline-flex items-center gap-1 rounded-full border border-blue-300 bg-blue-50 px-2 py-0.5 font-bold text-blue-800">
            ✓ 🪪 Gitcoin
          </span>
        ) : null}
        {decoded?.og69Verified ? (
          <span className="inline-flex items-center gap-1 rounded-full border border-amber-400 bg-amber-50 px-2 py-0.5 font-bold text-amber-900">
            👑 OG69
          </span>
        ) : null}
        {effectiveSyncedTxSig ? (
          <a
            href={`https://solscan.io/tx/${effectiveSyncedTxSig}`}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 rounded-full border border-emerald-400 bg-emerald-50 px-2 py-0.5 font-bold text-emerald-800 hover:underline"
          >
            ✓ Synced to PDA ↗
          </a>
        ) : null}
      </div>

      {/* Canonical Metrics Decoded Straight From Verified 77-Byte Leaf */}
      {decoded ? (
        <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-3">
          <div className="rounded border border-zinc-200 bg-zinc-50/70 p-3">
            <div className="text-[11px] text-zinc-500">Epoch</div>
            <div className="mt-0.5 font-mono text-base font-bold text-zinc-900">
              {displayEpoch}
            </div>
          </div>

          <div className="rounded border border-zinc-200 bg-zinc-50/70 p-3">
            <div className="text-[11px] text-zinc-500">Aggregated Karma</div>
            <div className="mt-0.5 text-base font-bold text-zinc-900">
              {formatSignedBigInt(decoded.karma)}
            </div>
          </div>

          <div className="rounded border border-zinc-200 bg-zinc-50/70 p-3">
            <div className="text-[11px] text-zinc-500">
              Effective Reputation USDC
            </div>
            <div className="mt-0.5 font-mono text-base font-bold text-blue-800">
              {formatMicroUsdc(decoded.reputationMicroUsdc)}
            </div>
          </div>

          <div className="rounded border border-zinc-200 bg-zinc-50/70 p-3">
            <div className="text-[11px] text-zinc-500">Comments + Posts</div>
            <div className="mt-0.5 text-base font-bold text-zinc-900">
              {decoded.commentCount.toLocaleString("en-US")}
            </div>
            <div className="mt-0.5 text-[10px] text-zinc-500">
              ↑ {decoded.upvotesReceived.toLocaleString("en-US")} · ↓{" "}
              {decoded.downvotesReceived.toLocaleString("en-US")}
            </div>
          </div>

          <div className="rounded border border-zinc-200 bg-zinc-50/70 p-3">
            <div className="text-[11px] text-zinc-500">Streak Days</div>
            <div className="mt-0.5 text-base font-bold text-zinc-900">
              {decoded.streakDays > 0 ? `🔥 ${decoded.streakDays}d` : "0d"}
            </div>
          </div>

          <div className="rounded border border-zinc-200 bg-zinc-50/70 p-3">
            <div className="text-[11px] text-zinc-500">
              PoH Prize Pool Eligibility
            </div>
            <div
              className={`mt-0.5 text-sm font-bold ${
                decoded.pohEligible ? "text-emerald-800" : "text-amber-800"
              }`}
            >
              {decoded.pohEligible ? "✓ Eligible" : "⚠ PoH Required (100+)"}
            </div>
            <div className="mt-0.5 text-[10px] text-zinc-500">
              {decoded.humanityVerified || decoded.gitcoinVerified
                ? "Verified Human"
                : decoded.pohEligible
                  ? `< ${POH_COMMENT_THRESHOLD} comments`
                  : `${POH_COMMENT_THRESHOLD}+ comments`}
            </div>
          </div>
        </div>
      ) : null}

      {/* Copyable Cryptographic Hashes */}
      <div className="mt-4 space-y-2 border-t border-zinc-200 pt-3 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-2 rounded border border-zinc-200 bg-zinc-50 px-3 py-1.5">
          <div className="min-w-0">
            <span className="font-bold text-zinc-600">reputationRoot: </span>
            <code
              title={snapshot.reputationRoot}
              className="font-mono text-zinc-900"
            >
              {shortAddr(snapshot.reputationRoot, 12, 10, 26)}
            </code>
          </div>
          <button
            type="button"
            onClick={() => void copyText("root", snapshot.reputationRoot)}
            className="cursor-pointer rounded border border-zinc-400 bg-white px-2 py-0.5 text-[11px] font-bold text-zinc-800 hover:bg-zinc-100"
          >
            {copiedKey === "root" ? "✓ Copied" : "Copy"}
          </button>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 rounded border border-zinc-200 bg-zinc-50 px-3 py-1.5">
          <div className="min-w-0">
            <span className="font-bold text-zinc-600">leafHash: </span>
            <code title={displayLeafHash} className="font-mono text-zinc-900">
              {shortAddr(displayLeafHash, 12, 10, 26)}
            </code>
          </div>
          <button
            type="button"
            onClick={() => void copyText("leaf", displayLeafHash)}
            className="cursor-pointer rounded border border-zinc-400 bg-white px-2 py-0.5 text-[11px] font-bold text-zinc-800 hover:bg-zinc-100"
          >
            {copiedKey === "leaf" ? "✓ Copied" : "Copy"}
          </button>
        </div>
      </div>

      {/* Validated External Anchor Links */}
      <div className="mt-3 flex flex-wrap items-center gap-2 text-xs">
        {validSolanaTxSig ? (
          <a
            href={`https://solscan.io/tx/${validSolanaTxSig}`}
            target="_blank"
            rel="noopener noreferrer"
            className="border-2 border-zinc-900 bg-white px-2.5 py-1 font-bold text-zinc-900 shadow-[2px_2px_0_#18181b] hover:bg-zinc-100"
          >
            Solscan Memo TX ↗
          </a>
        ) : null}

        {validArweaveTxId ? (
          <a
            href={`https://arweave.net/${validArweaveTxId}`}
            target="_blank"
            rel="noopener noreferrer"
            className="border-2 border-zinc-900 bg-white px-2.5 py-1 font-bold text-zinc-900 shadow-[2px_2px_0_#18181b] hover:bg-zinc-100"
          >
            Arweave Snapshot ↗
          </a>
        ) : null}

        <a
          href={`/api/v1/reputation/${encodeURIComponent(trimmedWallet)}/proof`}
          target="_blank"
          rel="noopener noreferrer"
          className="rounded border border-zinc-300 bg-zinc-50 px-2.5 py-1 font-mono text-[11px] font-semibold text-zinc-700 hover:bg-zinc-100 hover:text-zinc-900"
        >
          Proof JSON ↗
        </a>
      </div>

      {/* Owner-Only Solana PDA Sync Controls */}
      {isOwner && verification.valid ? (
        <OwnerPdaSyncControls
          key={trimmedWallet}
          wallet={trimmedWallet}
          epochDate={snapshot.epochDate}
          onChainSnapshotPda={snapshot.onChainSnapshotPda}
          onChainProfileExists={onChainProfileExists}
          existingSyncedTxSig={effectiveSyncedTxSig}
          onSyncedTxSig={(sig) =>
            setSessionSyncedTx({ wallet: trimmedWallet, sig })
          }
        />
      ) : null}
    </section>
  );
}
