"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  useAppAuth,
  type LinkedWalletItem,
} from "@/components/app-auth-context";

type Props = {
  primarySolanaWallet: string | null;
  primaryEthWallet: string | null;
  onPrimaryUpdated: () => Promise<void> | void;
};

function formatWalletClient(clientType: string, isEmbedded: boolean): string {
  if (isEmbedded) return "Privy Embedded";
  const normalized = clientType.trim().toLowerCase();
  if (!normalized || normalized === "unknown") return "External Wallet";
  if (normalized.includes("phantom")) return "Phantom";
  if (normalized.includes("solflare")) return "Solflare";
  if (normalized.includes("backpack")) return "Backpack";
  if (normalized.includes("metamask")) return "MetaMask";
  if (normalized.includes("coinbase")) return "Coinbase Wallet";
  if (normalized.includes("rainbow")) return "Rainbow";
  if (normalized.includes("rabby")) return "Rabby";
  if (normalized.includes("wallet_connect") || normalized.includes("walletconnect")) {
    return "WalletConnect";
  }
  return clientType
    .replace(/[_-]+/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

function shortAddr(addr: string): string {
  if (addr.length <= 16) return addr;
  return `${addr.slice(0, 6)}…${addr.slice(-6)}`;
}

function explorerUrlFor(chain: "solana" | "ethereum", address: string): string {
  return chain === "ethereum"
    ? `https://etherscan.io/address/${encodeURIComponent(address)}`
    : `https://solscan.io/account/${encodeURIComponent(address)}`;
}

export function ConnectedWalletsPanel({
  primarySolanaWallet,
  primaryEthWallet,
  onPrimaryUpdated,
}: Props) {
  const {
    user,
    getAccessToken,
    linkWallet,
    unlinkWallet,
    connectedWallets,
  } = useAppAuth();

  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ kind: "ok" | "err"; text: string } | null>(
    null
  );
  const autoSyncedRef = useRef<Set<string>>(new Set());

  // Merge Privy linked/session wallets with any DB-saved primary wallets so nothing is hidden
  const wallets = useMemo<LinkedWalletItem[]>(() => {
    const map = new Map<string, LinkedWalletItem>();
    for (const w of connectedWallets) {
      const norm = w.chainType === "ethereum" ? w.address.toLowerCase() : w.address;
      map.set(`${w.chainType}:${norm}`, w);
    }

    if (primarySolanaWallet) {
      const key = `solana:${primarySolanaWallet}`;
      if (!map.has(key)) {
        map.set(key, {
          address: primarySolanaWallet,
          chainType: "solana",
          walletClientType: "saved",
          isEmbedded: false,
          linked: false,
          connectedNow: false,
        });
      }
    }
    if (primaryEthWallet) {
      const normEth = primaryEthWallet.toLowerCase();
      const key = `ethereum:${normEth}`;
      if (!map.has(key)) {
        map.set(key, {
          address: primaryEthWallet,
          chainType: "ethereum",
          walletClientType: "saved",
          isEmbedded: false,
          linked: false,
          connectedNow: false,
        });
      }
    }

    return [...map.values()];
  }, [connectedWallets, primarySolanaWallet, primaryEthWallet]);

  // If the user links a brand-new Solana or Ethereum wallet and didn't have one saved as
  // primary in Postgres yet, sync it automatically so Collect payouts & Passport work immediately.
  useEffect(() => {
    const firstSol = connectedWallets.find((w) => w.chainType === "solana" && w.linked);
    const firstEth = connectedWallets.find((w) => w.chainType === "ethereum" && w.linked);
    const payload: { walletAddress?: string; ethWalletAddress?: string } = {};

    if (!primarySolanaWallet && firstSol && !autoSyncedRef.current.has(`sol:${firstSol.address}`)) {
      autoSyncedRef.current.add(`sol:${firstSol.address}`);
      payload.walletAddress = firstSol.address;
    }
    if (
      !primaryEthWallet &&
      firstEth &&
      !autoSyncedRef.current.has(`eth:${firstEth.address.toLowerCase()}`)
    ) {
      autoSyncedRef.current.add(`eth:${firstEth.address.toLowerCase()}`);
      payload.ethWalletAddress = firstEth.address.toLowerCase();
    }

    if (!payload.walletAddress && !payload.ethWalletAddress) return;

    let active = true;
    void (async () => {
      try {
        const token = await getAccessToken();
        if (!token || !active) return;
        const res = await fetch("/api/me/payout-preference", {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify(payload),
        });
        if (res.ok && active) {
          await onPrimaryUpdated();
        }
      } catch {
        // Non-fatal; user can still click Set Primary manually
      }
    })();

    return () => {
      active = false;
    };
  }, [
    connectedWallets,
    primarySolanaWallet,
    primaryEthWallet,
    getAccessToken,
    onPrimaryUpdated,
  ]);

  const totalLinkedAccounts = user?.linkedAccounts?.length ?? 0;

  async function handleSetPrimary(w: LinkedWalletItem) {
    const key = `primary:${w.chainType}:${w.address}`;
    setBusyKey(key);
    setFeedback(null);
    try {
      const token = await getAccessToken();
      if (!token) {
        setFeedback({ kind: "err", text: "Please sign in again to update your primary wallet." });
        return;
      }
      const res = await fetch("/api/me/payout-preference", {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(
          w.chainType === "ethereum"
            ? { ethWalletAddress: w.address.toLowerCase() }
            : { walletAddress: w.address }
        ),
      });
      const json = (await res.json().catch(() => null)) as { error?: string } | null;
      if (!res.ok) {
        setFeedback({
          kind: "err",
          text: json?.error || "Could not set primary wallet.",
        });
        return;
      }
      await onPrimaryUpdated();
      setFeedback({
        kind: "ok",
        text: `Primary ${w.chainType === "ethereum" ? "Ethereum" : "Solana"} wallet updated to ${shortAddr(w.address)}.`,
      });
    } catch (err) {
      setFeedback({
        kind: "err",
        text: err instanceof Error ? err.message : "Could not update primary wallet.",
      });
    } finally {
      setBusyKey(null);
    }
  }

  async function handleUnlink(w: LinkedWalletItem) {
    const key = `unlink:${w.chainType}:${w.address}`;
    setBusyKey(key);
    setFeedback(null);
    try {
      await unlinkWallet(w.address);
      setFeedback({
        kind: "ok",
        text: `Unlinked ${shortAddr(w.address)} from your profile.`,
      });
    } catch (err) {
      setFeedback({
        kind: "err",
        text:
          err instanceof Error
            ? err.message
            : "Could not unlink wallet. Make sure you keep at least one login method connected.",
      });
    } finally {
      setBusyKey(null);
    }
  }

  function handleCopy(address: string, key: string) {
    void navigator.clipboard?.writeText(address);
    setCopiedKey(key);
    setTimeout(() => {
      setCopiedKey((cur) => (cur === key ? null : cur));
    }, 1500);
  }

  const solCount = wallets.filter((w) => w.chainType === "solana").length;
  const ethCount = wallets.filter((w) => w.chainType === "ethereum").length;

  return (
    <section id="connected-wallets" className="card space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-black uppercase tracking-wider text-zinc-900">
              Connected Wallets
            </h3>
            <span className="rounded-full border border-zinc-300 bg-zinc-100 px-2 py-0.5 font-mono text-[11px] font-bold text-zinc-700">
              {wallets.length} {wallets.length === 1 ? "wallet" : "wallets"}
            </span>
            {solCount > 0 && (
              <span className="rounded-full border border-purple-300 bg-purple-50 px-2 py-0.5 text-[10px] font-bold text-purple-800">
                {solCount} SOL
              </span>
            )}
            {ethCount > 0 && (
              <span className="rounded-full border border-indigo-300 bg-indigo-50 px-2 py-0.5 text-[10px] font-bold text-indigo-800">
                {ethCount} ETH
              </span>
            )}
          </div>
          <p className="mt-0.5 text-xs text-zinc-600">
            Link multiple Solana and Ethereum wallets to your profile. Pick a primary wallet per chain for{" "}
            <strong className="text-zinc-900">💸 Collect</strong> USDC payouts.
          </p>
        </div>

        <button
          type="button"
          onClick={() => {
            setFeedback(null);
            linkWallet();
          }}
          className="cursor-pointer border-2 border-zinc-900 bg-blue-700 px-3.5 py-1.5 text-xs font-black text-white shadow-[2px_2px_0_#18181b] hover:bg-blue-800"
        >
          + Connect Wallet
        </button>
      </div>

      {feedback && (
        <p
          className={`rounded border px-2.5 py-1.5 text-xs font-semibold ${
            feedback.kind === "ok"
              ? "border-emerald-300 bg-emerald-50 text-emerald-800"
              : "border-red-300 bg-red-50 text-red-700"
          }`}
        >
          {feedback.text}
        </p>
      )}

      {wallets.length === 0 ? (
        <div className="rounded border-2 border-dashed border-zinc-300 bg-zinc-50 p-4 text-center">
          <p className="text-xs font-semibold text-zinc-700">
            No wallets linked yet. Connect Phantom, MetaMask, Solflare, Coinbase Wallet, or any supported wallet.
          </p>
          <button
            type="button"
            onClick={() => linkWallet()}
            className="mt-2.5 cursor-pointer border-2 border-zinc-900 bg-white px-3 py-1 text-xs font-black text-zinc-900 shadow-[2px_2px_0_#18181b] hover:bg-zinc-100"
          >
            + Connect Your First Wallet
          </button>
        </div>
      ) : (
        <div className="divide-y divide-zinc-200 rounded border-2 border-zinc-900 bg-white">
          {wallets.map((w) => {
            const norm = w.chainType === "ethereum" ? w.address.toLowerCase() : w.address;
            const rowKey = `${w.chainType}:${norm}`;
            const isPrimary =
              w.chainType === "ethereum"
                ? Boolean(primaryEthWallet && primaryEthWallet.toLowerCase() === norm)
                : Boolean(primarySolanaWallet && primarySolanaWallet === w.address);
            const canUnlink = w.linked && !w.isEmbedded && totalLinkedAccounts > 1;
            const settingPrimary = busyKey === `primary:${w.chainType}:${w.address}`;
            const unlinking = busyKey === `unlink:${w.chainType}:${w.address}`;

            return (
              <div
                key={rowKey}
                className="flex flex-wrap items-center justify-between gap-2.5 px-3 py-2.5 text-xs"
              >
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span
                      className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-black uppercase ${
                        w.chainType === "solana"
                          ? "border-purple-300 bg-purple-50 text-purple-800"
                          : "border-indigo-300 bg-indigo-50 text-indigo-800"
                      }`}
                    >
                      {w.chainType === "solana" ? "SOL" : "ETH"}
                    </span>
                    <span className="font-bold text-zinc-900">
                      {formatWalletClient(w.walletClientType, w.isEmbedded)}
                    </span>
                    {isPrimary && (
                      <span className="rounded-full border border-emerald-700 bg-emerald-50 px-2 py-0.5 text-[10px] font-black text-emerald-800">
                        Primary Payout
                      </span>
                    )}
                    {w.connectedNow && (
                      <span className="inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50/70 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-700">
                        <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                        Active
                      </span>
                    )}
                    {w.linked && !w.isEmbedded && (
                      <span className="rounded-full border border-zinc-200 bg-zinc-50 px-1.5 py-0.5 text-[10px] font-semibold text-zinc-600">
                        Linked
                      </span>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-2 font-mono text-[11px] text-zinc-700">
                    <span title={w.address} className="break-all text-zinc-900 sm:hidden">
                      {shortAddr(w.address)}
                    </span>
                    <span title={w.address} className="hidden break-all text-zinc-900 sm:inline">
                      {w.address}
                    </span>
                    <button
                      type="button"
                      onClick={() => handleCopy(w.address, rowKey)}
                      className="cursor-pointer rounded border border-zinc-300 bg-zinc-50 px-1.5 py-0.5 font-sans text-[10px] font-bold text-zinc-700 hover:bg-zinc-100"
                    >
                      {copiedKey === rowKey ? "Copied" : "Copy"}
                    </button>
                    <a
                      href={explorerUrlFor(w.chainType, w.address)}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="font-sans text-[10px] font-semibold text-blue-700 underline hover:text-blue-900"
                    >
                      {w.chainType === "ethereum" ? "Etherscan ↗" : "Solscan ↗"}
                    </a>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  {!isPrimary && (
                    <button
                      type="button"
                      disabled={busyKey !== null}
                      onClick={() => void handleSetPrimary(w)}
                      className="cursor-pointer rounded border border-zinc-900 bg-white px-2.5 py-1 text-[11px] font-bold text-zinc-900 hover:bg-zinc-100 disabled:opacity-50"
                    >
                      {settingPrimary ? "Saving…" : "Set Primary"}
                    </button>
                  )}
                  {canUnlink && (
                    <button
                      type="button"
                      disabled={busyKey !== null}
                      onClick={() => void handleUnlink(w)}
                      className="cursor-pointer rounded border border-red-300 bg-white px-2.5 py-1 text-[11px] font-bold text-red-700 hover:bg-red-50 disabled:opacity-50"
                    >
                      {unlinking ? "Removing…" : "Unlink"}
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
