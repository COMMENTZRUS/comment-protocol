"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { Connection, PublicKey, Transaction } from "@solana/web3.js";
import { useAppAuth } from "@/components/app-auth-context";
import type { PayoutChain, PrizePoolTopicType } from "@/lib/prize-pools/config";
import {
  addSolanaPoolDonationLegsToTx,
  computeSolanaPoolDonationLegs,
} from "@/lib/prize-pools/solana-donation-legs";
import {
  CANONICAL_ETH_USDC_CONTRACT,
  CANONICAL_SOLANA_USDC_MINT,
  formatMicroUsdc,
  parseUsdcToMicro,
  pctFromBps,
} from "@/lib/format";
import {
  encodeErc20Transfer,
  ensureEvmChainAndSend,
  getInjectedEvmProvider,
  getInjectedSolanaProvider,
} from "@/lib/wallet-usdc";
import {
  getBrowserSolanaRpcUrl,
  waitForSolanaTxStatus,
} from "@/lib/solana-client-rpc";

type PoolSnapshot = {
  id: string;
  topicType: string;
  topicKey: string;
  label: string;
  dailyDistributionBps: number;
  topN: number;
  poolShareBps?: number;
  protocolFeeBps?: number;
  solanaBalanceMicroUsdc: string;
  ethBalanceMicroUsdc: string;
  totalBalanceMicroUsdc: string;
  dailyPayoutMicroUsdc: string;
  totalDonatedMicroUsdc: string;
  totalDistributedMicroUsdc: string;
  totalClaimedMicroUsdc?: string;
  lastDistributedAt: string | null;
  solanaSplitterPda: string | null;
  solanaDepositOwner: string;
  solanaDepositAta: string;
  solanaReserveAddress?: string;
  solanaRevenueAddress?: string;
  solanaUsdcMint: string;
  ethSplitterAddress: string | null;
  ethDepositAddress: string | null;
  ethUsdcAddress: string;
  ethChainId: number;
};

type LeaderboardRow = {
  rank: number;
  userId: string;
  username: string | null;
  score: number;
  commentCount: number;
  shareBps: number;
  preferredPayoutChain: PayoutChain;
  hasSolanaWallet: boolean;
  hasEthWallet: boolean;
  projectedDailyMicroUsdc: string;
};

type DonationRow = {
  id: string;
  chain: string;
  donorAddress: string;
  donorUsername: string | null;
  amountMicroUsdc: string;
  txHash: string;
  verifiedOnChain: boolean;
  createdAt: string;
};

type MeRewards = {
  userId: string;
  walletAddress: string | null;
  ethWalletAddress: string | null;
  preferredPayoutChain: string;
  poolAccruedMicroUsdc: string;
  poolClaimedMicroUsdc: string;
  globalAccruedMicroUsdc: string;
  myRank: number | null;
};

type AllTimeCollectorRow = {
  rank: number;
  userId: string;
  username: string | null;
  totalCollectedMicroUsdc: string;
  payoutCount: number;
  lastCollectedAt: string | null;
  preferredPayoutChain: PayoutChain;
};

type PoolApiResponse = {
  pool: PoolSnapshot;
  leaderboard: LeaderboardRow[];
  allTimeCollectors?: AllTimeCollectorRow[];
  recentDonations: DonationRow[];
  me: MeRewards | null;
};

export function PrizePoolPanel({
  topicType,
  topicKey,
  label,
  embedded = false,
  defaultOpenDonate = false,
  headerBar,
}: {
  topicType: PrizePoolTopicType;
  topicKey: string;
  label?: string;
  embedded?: boolean;
  defaultOpenDonate?: boolean;
  /** Single-row domain header bar matching the homepage mock (`hostname | members | comments | 1% daily | $X.XX PRIZE POOL`). */
  headerBar?: {
    title: string;
    memberCount: number;
    commentCount: number;
  };
}) {
  const {
    authenticated,
    getAccessToken,
    solanaWalletAddress: privySolAddress,
    isExternalSolanaWallet,
    ethWalletAddress: privyEthAddress,
    sendPrivySolanaTransaction,
    sendPrivyEthTransaction,
  } = useAppAuth();
  const [data, setData] = useState<PoolApiResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [activeTab, setActiveTab] = useState<"none" | "donate" | "leaderboard">(
    defaultOpenDonate ? "donate" : "none"
  );

  useEffect(() => {
    if (typeof window === "undefined") return;
    const params = new URLSearchParams(window.location.search);
    if (params.get("donate") === "1") {
      setActiveTab("donate");
    }
  }, []);

  // Donate state
  const [donateChain, setDonateChain] = useState<PayoutChain>("solana");
  const [donateAmount, setDonateAmount] = useState("25");
  const [manualTxHash, setManualTxHash] = useState("");
  const [donateBusy, setDonateBusy] = useState(false);
  const [donateMsg, setDonateMsg] = useState<string | null>(null);
  const [donateErr, setDonateErr] = useState<string | null>(null);
  const [confirmPermanent, setConfirmPermanent] = useState(false);

  const loadPool = useCallback(async () => {
    try {
      setError(null);
      const headers: HeadersInit = {};
      if (authenticated) {
        const token = await getAccessToken().catch(() => null);
        if (token) headers.Authorization = `Bearer ${token}`;
      }
      const qs = label ? `?label=${encodeURIComponent(label)}` : "";
      const res = await fetch(
        `/api/pools/${encodeURIComponent(topicType)}/${encodeURIComponent(topicKey)}${qs}`,
        { headers, cache: "no-store" }
      );
      if (!res.ok) {
        const j = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(j.error || `Failed to load prize pool (${res.status})`);
      }
      const json = (await res.json()) as PoolApiResponse;
      setData(json);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load prize pool");
    } finally {
      setLoading(false);
    }
  }, [authenticated, getAccessToken, label, topicKey, topicType]);

  useEffect(() => {
    void loadPool();
  }, [loadPool]);

  async function verifyAndCreditTx(chain: PayoutChain, txHash: string) {
    const headers: HeadersInit = { "Content-Type": "application/json" };
    if (authenticated) {
      const token = await getAccessToken().catch(() => null);
      if (token) headers.Authorization = `Bearer ${token}`;
    }
    const res = await fetch("/api/pools/donate", {
      method: "POST",
      headers,
      body: JSON.stringify({
        topicType,
        topicKey,
        label,
        chain,
        txHash,
      }),
    });
    const j = (await res.json().catch(() => ({}))) as {
      error?: string;
      donation?: { amountMicroUsdc: string };
    };
    if (!res.ok) {
      throw new Error(j.error || `Verification failed (${res.status})`);
    }
    const credited = j.donation?.amountMicroUsdc
      ? formatMicroUsdc(j.donation.amountMicroUsdc)
      : "USDC";
    setDonateMsg(`Verified on-chain! Added ${credited} (${chain === "solana" ? "USDC-SOL" : "USDC-ETH"}) to this prize pool.`);
    setManualTxHash("");
    await loadPool();
  }

  async function handleWalletDonate() {
    if (!data) return;
    setDonateErr(null);
    setDonateMsg(null);
    const micro = parseUsdcToMicro(donateAmount);
    if (!micro) {
      setDonateErr("Enter a valid USDC amount (up to 6 decimals).");
      return;
    }

    setDonateBusy(true);
    try {
      if (donateChain === "solana") {
        if (data.pool.solanaUsdcMint !== CANONICAL_SOLANA_USDC_MINT) {
          throw new Error("Unexpected Solana USDC mint configuration.");
        }
        const connection = new Connection(getBrowserSolanaRpcUrl(), "confirmed");
        const mintPk = new PublicKey(CANONICAL_SOLANA_USDC_MINT);
        const donationLegs = computeSolanaPoolDonationLegs({
          topicType: data.pool.topicType || topicType,
          totalMicroUsdc: micro,
          solanaDepositOwner: data.pool.solanaDepositOwner,
          solanaRevenueAddress: data.pool.solanaRevenueAddress,
          poolShareBps: data.pool.poolShareBps,
        });
        const injectedSol = getInjectedSolanaProvider();

        const buildDonationTx = async (payerPk: PublicKey) => {
          const tx = addSolanaPoolDonationLegsToTx(new Transaction(), {
            payerPk,
            mintPk,
            legs: donationLegs,
          });
          const { blockhash } = await connection.getLatestBlockhash("confirmed");
          tx.recentBlockhash = blockhash;
          tx.feePayer = payerPk;
          return tx;
        };

        let sig: string;

        if (sendPrivySolanaTransaction && privySolAddress && isExternalSolanaWallet) {
          const payerPk = new PublicKey(privySolAddress);
          const tx = await buildDonationTx(payerPk);
          sig = await sendPrivySolanaTransaction(tx, connection);
        } else if (injectedSol) {
          const connected = injectedSol.publicKey
            ? { publicKey: injectedSol.publicKey }
            : await injectedSol.connect();
          const payerStr =
            connected?.publicKey?.toBase58() ?? injectedSol.publicKey?.toBase58();
          if (!payerStr) throw new Error("Could not read Solana wallet address.");
          const payerPk = new PublicKey(payerStr);
          const tx = await buildDonationTx(payerPk);
          const sent = await injectedSol.signAndSendTransaction(tx);
          sig = typeof sent === "string" ? sent : sent.signature;
        } else if (sendPrivySolanaTransaction && privySolAddress) {
          const payerPk = new PublicKey(privySolAddress);
          const tx = await buildDonationTx(payerPk);
          sig = await sendPrivySolanaTransaction(tx, connection);
        } else {
          throw new Error(
            "Sign in with Privy (embedded Solana wallet) or connect Phantom/Solflare/Backpack. You can also send USDC-SOL to the address below and verify the tx signature."
          );
        }

        setManualTxHash(sig);
        setDonateMsg(`Sent Solana tx ${sig.slice(0, 12)}… waiting for confirmation…`);
        await waitForSolanaTxStatus(connection, sig, "confirmed", 60_000);
        await verifyAndCreditTx("solana", sig);
      } else {
        const ethRecipient = data.pool.ethDepositAddress;
        if (!ethRecipient) {
          throw new Error(
            process.env.NODE_ENV !== "production"
              ? "Ethereum USDC vault address is not configured yet (set NEXT_PUBLIC_ETH_PRIZE_TREASURY_ADDRESS)."
              : "Ethereum USDC donations are temporarily unavailable. Please use USDC (Solana) instead."
          );
        }
        if (data.pool.ethUsdcAddress.toLowerCase() !== CANONICAL_ETH_USDC_CONTRACT) {
          throw new Error("Unexpected Ethereum USDC contract configuration.");
        }
        const calldata = encodeErc20Transfer(ethRecipient, micro);
        const targetChainId = data.pool.ethChainId || 1;
        let txHash: string;

        if (sendPrivyEthTransaction && privyEthAddress) {
          // Primary path: Privy embedded or Privy-connected Ethereum wallet
          txHash = await sendPrivyEthTransaction({
            to: CANONICAL_ETH_USDC_CONTRACT as `0x${string}`,
            data: calldata,
            chainId: targetChainId,
          });
        } else {
          // Fallback: direct injected EVM wallet (MetaMask / Coinbase / Rainbow)
          const eth = getInjectedEvmProvider();
          if (!eth) {
            throw new Error(
              "Sign in with Privy (embedded Ethereum wallet) or connect MetaMask/Coinbase/Rainbow. You can also send USDC-ETH directly to the vault address below and verify the tx hash."
            );
          }
          const accounts = (await eth.request({
            method: "eth_requestAccounts",
          })) as string[];
          const from = accounts?.[0];
          if (!from) throw new Error("Could not connect Ethereum wallet.");

          txHash = await ensureEvmChainAndSend(eth, {
            targetChainId,
            from,
            to: CANONICAL_ETH_USDC_CONTRACT,
            data: calldata,
          });
        }

        setManualTxHash(txHash);
        setDonateMsg(
          `Submitted Ethereum tx ${txHash.slice(0, 14)}… verifying on-chain receipt…`
        );
        let lastVerifyErr: unknown = null;
        for (let attempt = 0; attempt < 3; attempt++) {
          await new Promise((r) => setTimeout(r, attempt === 0 ? 4_000 : 5_000));
          try {
            await verifyAndCreditTx("ethereum", txHash);
            lastVerifyErr = null;
            break;
          } catch (verifyErr) {
            lastVerifyErr = verifyErr;
            if (attempt < 2) {
              setDonateMsg(
                `Waiting for Ethereum confirmation (${attempt + 2}/3)… tx ${txHash.slice(0, 14)}…`
              );
            }
          }
        }
        if (lastVerifyErr) {
          throw lastVerifyErr;
        }
      }
    } catch (err) {
      setDonateErr(err instanceof Error ? err.message : "Donation failed.");
    } finally {
      setDonateBusy(false);
    }
  }

  async function handleManualVerify() {
    if (!manualTxHash.trim()) return;
    setDonateErr(null);
    setDonateMsg(null);
    setDonateBusy(true);
    try {
      await verifyAndCreditTx(donateChain, manualTxHash.trim());
    } catch (err) {
      setDonateErr(err instanceof Error ? err.message : "Verification failed.");
    } finally {
      setDonateBusy(false);
    }
  }

  const wrapperClass = headerBar
    ? "border-b-2 border-zinc-900 bg-white px-4 py-2.5 text-zinc-900"
    : embedded
      ? "border-b-2 border-zinc-900 bg-gradient-to-r from-emerald-50 via-white to-amber-50 px-4 py-3 text-zinc-900"
      : "card !bg-gradient-to-r !from-emerald-50 !via-white !to-amber-50 text-zinc-900";

  if (loading) {
    return (
      <div className={wrapperClass}>
        {headerBar ? (
          <div className="flex flex-wrap items-center justify-between gap-x-5 gap-y-1 text-sm">
            <span className="font-bold text-black">{headerBar.title}</span>
            <span className="text-zinc-700">
              {headerBar.memberCount.toLocaleString()}{" "}
              {headerBar.memberCount === 1 ? "member" : "members"}
            </span>
            <span className="text-zinc-700">
              {headerBar.commentCount.toLocaleString()}{" "}
              {headerBar.commentCount === 1 ? "comment" : "comments"}
            </span>
            <span className="font-semibold text-zinc-900">1% daily</span>
            <span className="font-extrabold uppercase tracking-wide text-green-600">
              Loading prize pool…
            </span>
          </div>
        ) : (
          <p className="text-xs font-semibold text-zinc-600">
            Loading USDC prize pool…
          </p>
        )}
      </div>
    );
  }

  if (error || !data) {
    return (
      <div className={wrapperClass}>
        <p className="text-xs font-semibold text-amber-800">
          Prize pool unavailable: {error ?? "unknown error"}
        </p>
      </div>
    );
  }

  const { pool, leaderboard, recentDonations } = data;
  const allTimeCollectors = data.allTimeCollectors ?? [];
  const dailyPct = pctFromBps(pool.dailyDistributionBps);

  return (
    <div className={wrapperClass}>
      {/* Top Summary Strip */}
      {headerBar ? (
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-4 gap-y-2">
          <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1 text-sm">
            <span className="break-all font-bold text-black sm:break-words">
              {headerBar.title}
            </span>
            <span className="text-zinc-800">
              {(() => {
                const count = Math.max(
                  headerBar.memberCount,
                  leaderboard.length,
                  allTimeCollectors.length
                );
                return `${count.toLocaleString()} ${count === 1 ? "member" : "members"}`;
              })()}
            </span>
            <span className="text-zinc-800">
              {headerBar.commentCount.toLocaleString()}{" "}
              {headerBar.commentCount === 1 ? "comment" : "comments"}
            </span>
            <span className="font-semibold text-zinc-900">{dailyPct}% daily</span>
            <span className="font-extrabold uppercase tracking-wide text-green-600">
              {formatMicroUsdc(pool.totalBalanceMicroUsdc)} PRIZE POOL
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setActiveTab(activeTab === "donate" ? "none" : "donate")}
              title="Donate USDC (Solana or Ethereum) to this prize pool"
              className="inline-flex cursor-pointer items-center gap-1.5 rounded border-2 border-zinc-900 bg-green-500 px-3.5 py-1.5 text-sm font-black text-white shadow-[3px_3px_0_#18181b] transition hover:bg-green-600 active:translate-x-[1px] active:translate-y-[1px]"
            >
              <span className="inline-flex h-5 w-5 items-center justify-center rounded-full bg-white text-base font-black leading-none text-green-600">
                +
              </span>
              <span>Donate USDC</span>
            </button>
            <button
              type="button"
              onClick={() =>
                setActiveTab(activeTab === "leaderboard" ? "none" : "leaderboard")
              }
              title={`All-time Top ${pool.topN} commenters by USDC collected from this pool`}
              className="cursor-pointer border-2 border-zinc-900 bg-white px-2.5 py-1 text-xs font-bold text-zinc-900 shadow-[2px_2px_0_#18181b] hover:bg-zinc-100"
            >
              🏆 Top {pool.topN} ({allTimeCollectors.length})
            </button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
            <span className="inline-flex items-center gap-1 border-2 border-zinc-900 bg-amber-300 px-2 py-0.5 text-[11px] font-black uppercase tracking-wider text-zinc-900">
              💰 USDC Prize Pool
            </span>
            <span className="text-lg font-black text-emerald-700">
              {formatMicroUsdc(pool.totalBalanceMicroUsdc)}{" "}
              <span className="text-xs font-bold text-zinc-600">USDC</span>
            </span>
            <span className="text-xs font-semibold text-zinc-700">
              <strong className="text-zinc-900">{dailyPct}%/day</strong> (
              {formatMicroUsdc(pool.dailyPayoutMicroUsdc)}/day) →{" "}
              <strong className="text-zinc-900">Top {pool.topN}</strong> commenters
            </span>
            <span className="inline-flex flex-wrap items-center gap-1.5 text-[11px] text-zinc-600">
              <span className="rounded border border-zinc-300 bg-white px-1.5 py-0.5 font-mono">
                SOL {formatMicroUsdc(pool.solanaBalanceMicroUsdc)}
              </span>
              <span className="rounded border border-zinc-300 bg-white px-1.5 py-0.5 font-mono">
                ETH {formatMicroUsdc(pool.ethBalanceMicroUsdc)}
              </span>
              {pool.solanaSplitterPda && (
                <a
                  href={`https://solscan.io/account/${encodeURIComponent(pool.solanaDepositAta)}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  title={`Trustless Solana Multi-Splitter Reserve Vault (${pool.solanaDepositAta})`}
                  className="rounded border border-emerald-700 bg-emerald-50 px-1.5 py-0.5 font-sans text-[10px] font-bold text-emerald-800 hover:bg-emerald-100"
                >
                  🔒 On-Chain Vault ↗
                </a>
              )}
            </span>
          </div>

          {/* Action Buttons */}
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setActiveTab(activeTab === "donate" ? "none" : "donate")}
              title="Donate USDC (Solana or Ethereum) to this prize pool"
              className="inline-flex cursor-pointer items-center gap-1.5 rounded border-2 border-zinc-900 bg-green-500 px-3.5 py-1.5 text-sm font-black text-white shadow-[3px_3px_0_#18181b] transition hover:bg-green-600 active:translate-x-[1px] active:translate-y-[1px]"
            >
              <span className="inline-flex h-5 w-5 items-center justify-center rounded-full bg-white text-base font-black leading-none text-green-600">
                +
              </span>
              <span>Donate USDC</span>
            </button>
            <button
              type="button"
              onClick={() =>
                setActiveTab(activeTab === "leaderboard" ? "none" : "leaderboard")
              }
              title={`All-time Top ${pool.topN} commenters by USDC collected from this pool`}
              className="cursor-pointer border-2 border-zinc-900 bg-white px-3 py-1.5 text-xs font-bold text-zinc-900 shadow-[2px_2px_0_#18181b] hover:bg-zinc-100"
            >
              🏆 Top {pool.topN} ({allTimeCollectors.length})
            </button>
          </div>
        </div>
      )}

      {/* Donate USDC Drawer (Solana OR Ethereum) */}
      {activeTab === "donate" && (
        <div className="mt-3 rounded border-2 border-zinc-900 bg-white p-3.5 text-xs shadow-[3px_3px_0_#18181b]">
          <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
            <div>
              <p className="font-bold text-zinc-900">
                Anyone can fund this pool in USDC (Solana or Ethereum) — no sign-in required
              </p>
              <p className="text-[11px] text-zinc-500">
                Daily 1% payouts activate once a pool reaches $1.00 USDC (1/{pool.topN}th of 1% per Top {pool.topN} commenter; unused slots stay in the pool).
              </p>
            </div>
            <div className="inline-flex overflow-hidden rounded border-2 border-zinc-900">
              <button
                type="button"
                onClick={() => {
                  setDonateChain("solana");
                  setDonateErr(null);
                  setDonateMsg(null);
                }}
                className={`cursor-pointer px-3 py-1 font-bold ${
                  donateChain === "solana"
                    ? "bg-zinc-900 text-white"
                    : "bg-white text-zinc-800 hover:bg-zinc-100"
                }`}
              >
                USDC (Solana)
              </button>
              <button
                type="button"
                onClick={() => {
                  setDonateChain("ethereum");
                  setDonateErr(null);
                  setDonateMsg(null);
                }}
                className={`cursor-pointer px-3 py-1 font-bold ${
                  donateChain === "ethereum"
                    ? "bg-zinc-900 text-white"
                    : "bg-white text-zinc-800 hover:bg-zinc-100"
                }`}
              >
                USDC (Ethereum)
              </button>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {["5", "25", "100", "500"].map((preset) => (
              <button
                key={preset}
                type="button"
                onClick={() => setDonateAmount(preset)}
                className={`cursor-pointer rounded border px-2.5 py-1 font-mono font-bold ${
                  donateAmount === preset
                    ? "border-zinc-900 bg-emerald-100 text-emerald-900"
                    : "border-zinc-300 bg-zinc-50 text-zinc-700 hover:bg-zinc-100"
                }`}
              >
                ${preset}
              </button>
            ))}
            <input
              type="text"
              inputMode="decimal"
              value={donateAmount}
              onChange={(e) => setDonateAmount(e.target.value)}
              placeholder="Amount USDC"
              className="w-28 rounded border-2 border-zinc-900 px-2 py-1 font-mono text-zinc-900"
            />
            <button
              type="button"
              disabled={donateBusy || !confirmPermanent}
              onClick={handleWalletDonate}
              className="cursor-pointer border-2 border-zinc-900 bg-emerald-600 px-3 py-1 font-black text-white hover:bg-emerald-700 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {donateBusy
                ? "Processing…"
                : `Send $${donateAmount || "0"} ${donateChain === "solana" ? "USDC-SOL" : "USDC-ETH"}`}
            </button>
          </div>

          <div className="mt-2.5 rounded border border-amber-400 bg-amber-50 px-2.5 py-2 text-[11px] text-amber-950">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-bold">
                🔒 Permanent, permissionless on-chain vault for <code>{pool.label}</code>
              </span>
              {topicType === "domain" && (
                <a
                  href={`https://${encodeURIComponent(pool.topicKey)}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="font-bold text-blue-700 underline hover:text-blue-900"
                >
                  Verify https://{pool.topicKey} ↗
                </a>
              )}
            </div>
            <label className="mt-1 flex cursor-pointer items-start gap-2 leading-snug text-amber-900">
              <input
                type="checkbox"
                checked={confirmPermanent}
                onChange={(e) => setConfirmPermanent(e.target.checked)}
                className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-zinc-900"
              />
              <span>
                I verified <strong>{pool.label}</strong> is the intended target and understand
                on-chain prize pool deposits are permanent, non-transferable, and non-refundable.
              </span>
            </label>
          </div>

          {/* Direct deposit address + manual tx hash verification */}
          <div className="mt-3 rounded border border-zinc-200 bg-zinc-50 p-2.5">
            <p className="text-[11px] font-semibold text-zinc-700">
              {donateChain === "solana" ? (
                <>
                  Solana USDC Reserve Address:{" "}
                  <code className="break-all rounded bg-white px-1 py-0.5 font-mono text-zinc-900">
                    {topicType === "board"
                      ? pool.solanaReserveAddress || pool.solanaDepositOwner
                      : pool.solanaDepositOwner}
                  </code>
                  {topicType === "board" && (
                    <span className="ml-1.5 font-normal text-zinc-500">
                      (96.5% pool / 3.5% protocol fee)
                    </span>
                  )}
                </>
              ) : pool.ethDepositAddress ? (
                <>
                  Ethereum USDC Reserve Address:{" "}
                  <code className="break-all rounded bg-white px-1 py-0.5 font-mono text-zinc-900">
                    {pool.ethDepositAddress}
                  </code>
                </>
              ) : (
                <span className="text-amber-700">
                  {process.env.NODE_ENV !== "production"
                    ? "Ethereum USDC treasury vault address not configured yet (set NEXT_PUBLIC_ETH_PRIZE_TREASURY_ADDRESS). Solana USDC donations are live now!"
                    : "Ethereum USDC donations are temporarily unavailable. Solana USDC donations are live now!"}
                </span>
              )}
            </p>
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <input
                type="text"
                value={manualTxHash}
                onChange={(e) => setManualTxHash(e.target.value)}
                placeholder={
                  donateChain === "solana"
                    ? "Already sent USDC-SOL? Paste Solana signature to verify…"
                    : "Already sent USDC-ETH? Paste 0x tx hash to verify…"
                }
                className="min-w-0 w-full flex-1 rounded border border-zinc-300 bg-white px-2 py-1 font-mono text-[11px] text-zinc-900 sm:min-w-[240px]"
              />
              <button
                type="button"
                disabled={donateBusy || !manualTxHash.trim()}
                onClick={handleManualVerify}
                className="cursor-pointer rounded border border-zinc-900 bg-white px-2.5 py-1 text-[11px] font-bold text-zinc-900 hover:bg-zinc-100 disabled:opacity-50"
              >
                Verify Tx
              </button>
            </div>
          </div>

          {donateMsg && (
            <p className="mt-2 font-semibold text-emerald-700">{donateMsg}</p>
          )}
          {donateErr && (
            <p className="mt-2 font-semibold text-red-700">{donateErr}</p>
          )}

          {recentDonations.length > 0 && (
            <div className="mt-3 border-t border-zinc-200 pt-2">
              <p className="mb-1 text-[11px] font-bold uppercase tracking-wider text-zinc-500">
                Recent Verified Deposits
              </p>
              <div className="flex flex-wrap gap-2">
                {recentDonations.slice(0, 6).map((d) => (
                  <span
                    key={d.id}
                    className="rounded border border-zinc-200 bg-zinc-50 px-2 py-0.5 font-mono text-[11px] text-zinc-700"
                  >
                    +{formatMicroUsdc(d.amountMicroUsdc)} ({d.chain === "solana" ? "SOL" : "ETH"})
                    {d.donorUsername ? ` by @${d.donorUsername}` : ""}
                  </span>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {/* All-Time Top 30 Leaderboard Drawer */}
      {activeTab === "leaderboard" && (
        <div className="mt-3 rounded border-2 border-zinc-900 bg-white p-3.5 text-xs shadow-[3px_3px_0_#18181b]">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <p className="font-bold text-zinc-900">
              All-Time Top {pool.topN} — Most USDC Collected from {pool.label}
            </p>
            <span className="text-[11px] font-semibold text-emerald-700">
              Total collected all time: {formatMicroUsdc(pool.totalClaimedMicroUsdc ?? "0")} USDC
            </span>
          </div>

          {allTimeCollectors.length === 0 ? (
            <p className="py-3 text-zinc-500">
              No one has collected from this prize pool yet — post a comment, earn a daily Top {pool.topN} payout ({dailyPct}%/day at 3:00 AM EST / Midnight PST), and collect USDC from your Profile to claim #1!
            </p>
          ) : (
            <div className="max-h-72 overflow-y-auto">
              <table className="w-full border-collapse text-left">
                <thead>
                  <tr className="border-b-2 border-zinc-900 text-[11px] uppercase text-zinc-500">
                    <th className="py-1 pr-2">#</th>
                    <th className="py-1 pr-2">Commenter</th>
                    <th className="py-1 pr-2 text-right">Total Collected</th>
                    <th className="py-1 pr-2 text-right">Last Collected</th>
                    <th className="py-1 text-right">Payout Rail</th>
                  </tr>
                </thead>
                <tbody>
                  {allTimeCollectors.map((row) => (
                    <tr
                      key={row.userId}
                      className="border-b border-zinc-100 hover:bg-zinc-50"
                    >
                      <td className="py-1.5 pr-2 font-mono font-bold text-zinc-700">
                        {row.rank}
                      </td>
                      <td className="py-1.5 pr-2 font-semibold text-zinc-900">
                        {row.username ? (
                          <Link
                            href={`/user/${encodeURIComponent(row.username)}`}
                            className="hover:underline"
                          >
                            @{row.username}
                          </Link>
                        ) : (
                          `user_${row.userId.slice(0, 6)}`
                        )}
                        <span className="ml-1.5 text-[10px] font-normal text-zinc-500">
                          ({row.payoutCount} {row.payoutCount === 1 ? "payout" : "payouts"})
                        </span>
                      </td>
                      <td className="py-1.5 pr-2 text-right font-mono font-bold text-emerald-700">
                        {formatMicroUsdc(row.totalCollectedMicroUsdc)}
                      </td>
                      <td className="py-1.5 pr-2 text-right font-mono text-[11px] text-zinc-600">
                        {row.lastCollectedAt
                          ? new Date(row.lastCollectedAt).toLocaleDateString("en-US", {
                              month: "short",
                              day: "numeric",
                              year: "numeric",
                            })
                          : "—"}
                      </td>
                      <td className="py-1.5 text-right">
                        <span
                          className={`rounded px-1.5 py-0.5 font-mono text-[10px] font-bold ${
                            row.preferredPayoutChain === "ethereum"
                              ? "bg-indigo-100 text-indigo-800"
                              : "bg-emerald-100 text-emerald-800"
                          }`}
                        >
                          {row.preferredPayoutChain === "ethereum" ? "USDC-ETH" : "USDC-SOL"}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <p className="mt-2.5 border-t border-zinc-200 pt-2 text-[11px] text-zinc-600">
            Daily {dailyPct}% payouts split across Today&apos;s Top {pool.topN} commenters at 3:00 AM EST / Midnight PST. Collect your rewards from your{" "}
            <Link
              href="/profile#collect"
              className="font-bold text-blue-700 underline hover:text-blue-900"
            >
              Profile → Comment Earnings Wallet
            </Link>{" "}
            to appear on the all-time Top {pool.topN}.
          </p>
        </div>
      )}
    </div>
  );
}
