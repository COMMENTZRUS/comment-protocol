"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { Connection, PublicKey, Transaction } from "@solana/web3.js";
import {
  createAssociatedTokenAccountInstruction,
  createTransferInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { useAppAuth } from "@/components/app-auth-context";
import type { PayoutChain, PrizePoolTopicType } from "@/lib/prize-pools/config";

type PoolSnapshot = {
  id: string;
  topicType: string;
  topicKey: string;
  label: string;
  dailyDistributionBps: number;
  topN: number;
  solanaBalanceMicroUsdc: string;
  ethBalanceMicroUsdc: string;
  totalBalanceMicroUsdc: string;
  dailyPayoutMicroUsdc: string;
  totalDonatedMicroUsdc: string;
  totalDistributedMicroUsdc: string;
  lastDistributedAt: string | null;
  solanaSplitterPda: string | null;
  solanaDepositOwner: string;
  solanaDepositAta: string;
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

type PoolApiResponse = {
  pool: PoolSnapshot;
  leaderboard: LeaderboardRow[];
  recentDonations: DonationRow[];
  me: MeRewards | null;
};

function fmtUsdc(microStr: string | bigint): string {
  const raw = typeof microStr === "bigint" ? microStr : BigInt(microStr || "0");
  const whole = raw / BigInt(1000000);
  const frac = raw % BigInt(1000000);
  const cents = frac / BigInt(10000);
  if (whole === BigInt(0) && cents === BigInt(0) && frac > BigInt(0)) {
    return `$0.${frac.toString().padStart(6, "0").replace(/0+$/, "")}`;
  }
  return `$${whole.toLocaleString("en-US")}.${cents.toString().padStart(2, "0")}`;
}

function parseUsdcMicro(input: string): bigint | null {
  const clean = input.trim().replace(/[$,\s]/g, "");
  if (!/^\d+(\.\d{1,6})?$/.test(clean)) return null;
  const [whole, frac = ""] = clean.split(".");
  try {
    const v = BigInt(whole) * BigInt(1000000) + BigInt(frac.padEnd(6, "0"));
    return v > BigInt(0) ? v : null;
  } catch {
    return null;
  }
}

function encodeErc20Transfer(toAddress: string, amountMicroUsdc: bigint): string {
  const selector = "a9059cbb";
  const addrHex = toAddress.toLowerCase().replace(/^0x/, "").padStart(64, "0");
  const amtHex = amountMicroUsdc.toString(16).padStart(64, "0");
  return `0x${selector}${addrHex}${amtHex}`;
}

type InjectedSolanaProvider = {
  isPhantom?: boolean;
  publicKey?: { toBase58(): string; toBytes(): Uint8Array };
  connect: () => Promise<{ publicKey?: { toBase58(): string } }>;
  signAndSendTransaction: (
    tx: Transaction
  ) => Promise<{ signature: string } | string>;
};

type InjectedEthProvider = {
  request: (args: { method: string; params?: unknown[] }) => Promise<unknown>;
};

function getInjectedSolana(): InjectedSolanaProvider | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as {
    phantom?: { solana?: InjectedSolanaProvider };
    solana?: InjectedSolanaProvider;
    solflare?: InjectedSolanaProvider;
  };
  return w.phantom?.solana ?? w.solana ?? w.solflare ?? null;
}

function getInjectedEth(): InjectedEthProvider | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as { ethereum?: InjectedEthProvider };
  return w.ethereum ?? null;
}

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
    user,
    login,
    getAccessToken,
    solanaWalletAddress: privySolAddress,
    ethWalletAddress: privyEthAddress,
    sendPrivySolanaTransaction,
    sendPrivyEthTransaction,
  } = useAppAuth();
  const [data, setData] = useState<PoolApiResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [activeTab, setActiveTab] = useState<"none" | "donate" | "leaderboard" | "claim">(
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

  // Claim & payout preference state
  const [payoutChain, setPayoutChain] = useState<PayoutChain>("solana");
  const [solDest, setSolDest] = useState("");
  const [ethDest, setEthDest] = useState("");
  const [claimBusy, setClaimBusy] = useState(false);
  const [claimMsg, setClaimMsg] = useState<string | null>(null);
  const [claimErr, setClaimErr] = useState<string | null>(null);

  // Extract linked Privy wallets as convenient defaults
  const privyWallets = useMemo(() => {
    let sol = privySolAddress ?? "";
    let eth = privyEthAddress ?? "";
    const linked = (user?.linkedAccounts ?? []) as Array<{
      type?: string;
      chainType?: string;
      address?: string;
    }>;
    for (const acct of linked) {
      if (acct.type !== "wallet" || !acct.address) continue;
      if (acct.chainType === "solana" && !sol) sol = acct.address;
      if (acct.chainType === "ethereum" && !eth) eth = acct.address;
    }
    return { sol, eth };
  }, [privyEthAddress, privySolAddress, user]);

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
      if (json.me) {
        setPayoutChain(
          json.me.preferredPayoutChain === "ethereum" ? "ethereum" : "solana"
        );
        setSolDest((prev) => prev || json.me?.walletAddress || privyWallets.sol);
        setEthDest((prev) => prev || json.me?.ethWalletAddress || privyWallets.eth);
      } else {
        setSolDest((prev) => prev || privyWallets.sol);
        setEthDest((prev) => prev || privyWallets.eth);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load prize pool");
    } finally {
      setLoading(false);
    }
  }, [authenticated, getAccessToken, label, privyWallets.eth, privyWallets.sol, topicKey, topicType]);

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
      ? fmtUsdc(j.donation.amountMicroUsdc)
      : "USDC";
    setDonateMsg(`Verified on-chain! Added ${credited} (${chain === "solana" ? "USDC-SOL" : "USDC-ETH"}) to this prize pool.`);
    setManualTxHash("");
    await loadPool();
  }

  async function handleWalletDonate() {
    if (!data) return;
    setDonateErr(null);
    setDonateMsg(null);
    const micro = parseUsdcMicro(donateAmount);
    if (!micro) {
      setDonateErr("Enter a valid USDC amount (up to 6 decimals).");
      return;
    }

    setDonateBusy(true);
    try {
      if (donateChain === "solana") {
        const rpcUrl =
          process.env.NEXT_PUBLIC_SOLANA_RPC_URL?.trim() ||
          "https://api.mainnet-beta.solana.com";
        const connection = new Connection(rpcUrl, "confirmed");
        const mintPk = new PublicKey(data.pool.solanaUsdcMint);
        const destOwnerPk = new PublicKey(data.pool.solanaDepositOwner);

        let payerStr: string | undefined;
        let sig: string;

        if (sendPrivySolanaTransaction && privySolAddress) {
          // Primary path: Privy embedded or Privy-connected Solana wallet
          payerStr = privySolAddress;
          const payerPk = new PublicKey(payerStr);
          const fromAta = getAssociatedTokenAddressSync(mintPk, payerPk);
          const toAta = getAssociatedTokenAddressSync(mintPk, destOwnerPk, true);

          const tx = new Transaction();
          const toAtaInfo = await connection.getAccountInfo(toAta);
          if (!toAtaInfo) {
            tx.add(
              createAssociatedTokenAccountInstruction(payerPk, toAta, destOwnerPk, mintPk)
            );
          }
          tx.add(createTransferInstruction(fromAta, toAta, payerPk, micro));
          const { blockhash } = await connection.getLatestBlockhash("confirmed");
          tx.recentBlockhash = blockhash;
          tx.feePayer = payerPk;

          sig = await sendPrivySolanaTransaction(tx, connection);
        } else {
          // Fallback: direct injected Solana browser wallet
          const provider = getInjectedSolana();
          if (!provider) {
            throw new Error(
              "Sign in with Privy (embedded Solana wallet) or connect Phantom/Solflare/Backpack. You can also send USDC-SOL to the address below and verify the tx signature."
            );
          }
          const connected = await provider.connect();
          payerStr =
            connected?.publicKey?.toBase58() ?? provider.publicKey?.toBase58();
          if (!payerStr) throw new Error("Could not read Solana wallet address.");

          const payerPk = new PublicKey(payerStr);
          const fromAta = getAssociatedTokenAddressSync(mintPk, payerPk);
          const toAta = getAssociatedTokenAddressSync(mintPk, destOwnerPk, true);

          const tx = new Transaction();
          const toAtaInfo = await connection.getAccountInfo(toAta);
          if (!toAtaInfo) {
            tx.add(
              createAssociatedTokenAccountInstruction(payerPk, toAta, destOwnerPk, mintPk)
            );
          }
          tx.add(createTransferInstruction(fromAta, toAta, payerPk, micro));
          const { blockhash } = await connection.getLatestBlockhash("confirmed");
          tx.recentBlockhash = blockhash;
          tx.feePayer = payerPk;

          const sent = await provider.signAndSendTransaction(tx);
          sig = typeof sent === "string" ? sent : sent.signature;
        }

        setDonateMsg(`Sent Solana tx ${sig.slice(0, 12)}… waiting for confirmation…`);
        await connection.confirmTransaction(sig, "confirmed");
        await verifyAndCreditTx("solana", sig);
      } else {
        const ethRecipient = data.pool.ethDepositAddress;
        if (!ethRecipient) {
          throw new Error(
            "Ethereum USDC vault address is not configured yet (set NEXT_PUBLIC_ETH_PRIZE_TREASURY_ADDRESS)."
          );
        }
        const calldata = encodeErc20Transfer(ethRecipient, micro) as `0x${string}`;
        let txHash: string;

        if (sendPrivyEthTransaction && privyEthAddress) {
          // Primary path: Privy embedded or Privy-connected Ethereum wallet
          txHash = await sendPrivyEthTransaction({
            to: data.pool.ethUsdcAddress as `0x${string}`,
            data: calldata,
            chainId: data.pool.ethChainId,
          });
        } else {
          // Fallback: direct injected EVM wallet (MetaMask / Coinbase / Rainbow)
          const eth = getInjectedEth();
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

          const targetChainHex = `0x${data.pool.ethChainId.toString(16)}`;
          try {
            await eth.request({
              method: "wallet_switchEthereumChain",
              params: [{ chainId: targetChainHex }],
            });
          } catch {
            // User may already be on target chain or handle switch manually
          }

          txHash = (await eth.request({
            method: "eth_sendTransaction",
            params: [
              {
                from,
                to: data.pool.ethUsdcAddress,
                data: calldata,
                value: "0x0",
              },
            ],
          })) as string;
        }

        setDonateMsg(
          `Submitted Ethereum tx ${txHash.slice(0, 14)}… verifying on-chain receipt…`
        );
        await new Promise((r) => setTimeout(r, 4000));
        await verifyAndCreditTx("ethereum", txHash);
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

  async function handleSavePayoutPref() {
    if (!authenticated) {
      login();
      return;
    }
    setClaimErr(null);
    setClaimMsg(null);
    setClaimBusy(true);
    try {
      const token = await getAccessToken();
      if (!token) throw new Error("Sign in required.");
      const res = await fetch("/api/me/payout-preference", {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          preferredPayoutChain: payoutChain,
          ...(solDest.trim() ? { walletAddress: solDest.trim() } : {}),
          ...(ethDest.trim() ? { ethWalletAddress: ethDest.trim() } : {}),
        }),
      });
      const j = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(j.error || "Could not save payout preference.");
      setClaimMsg(
        `Saved! Future daily payouts & claims default to ${payoutChain === "ethereum" ? "USDC (Ethereum)" : "USDC (Solana)"}.`
      );
      await loadPool();
    } catch (err) {
      setClaimErr(err instanceof Error ? err.message : "Failed to save preference.");
    } finally {
      setClaimBusy(false);
    }
  }

  async function handleClaim() {
    if (!authenticated) {
      login();
      return;
    }
    if (!data) return;
    setClaimErr(null);
    setClaimMsg(null);
    const dest = payoutChain === "ethereum" ? ethDest.trim() : solDest.trim();
    if (!dest) {
      setClaimErr(
        `Enter your ${payoutChain === "ethereum" ? "Ethereum (0x...)" : "Solana"} wallet address first.`
      );
      return;
    }
    setClaimBusy(true);
    try {
      const token = await getAccessToken();
      if (!token) throw new Error("Sign in required.");
      const res = await fetch("/api/pools/claim", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          chain: payoutChain,
          destinationAddress: dest,
          poolId: data.pool.id,
        }),
      });
      const j = (await res.json().catch(() => ({}))) as {
        error?: string;
        claimedMicroUsdc?: string;
        txHash?: string;
      };
      if (!res.ok) throw new Error(j.error || "Claim failed.");
      setClaimMsg(
        `Claimed ${fmtUsdc(j.claimedMicroUsdc ?? "0")} on ${payoutChain === "ethereum" ? "Ethereum" : "Solana"}! Tx: ${j.txHash ?? ""}`
      );
      await loadPool();
    } catch (err) {
      setClaimErr(err instanceof Error ? err.message : "Claim failed.");
    } finally {
      setClaimBusy(false);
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
              {headerBar.memberCount.toLocaleString()} members
            </span>
            <span className="text-zinc-700">
              {headerBar.commentCount.toLocaleString()} comments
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

  const { pool, leaderboard, recentDonations, me } = data;
  const dailyPct = (pool.dailyDistributionBps / 100).toFixed(
    pool.dailyDistributionBps % 100 === 0 ? 0 : 2
  );
  const myPoolAccrued = BigInt(me?.poolAccruedMicroUsdc ?? "0");

  return (
    <div className={wrapperClass}>
      {/* Top Summary Strip */}
      {headerBar ? (
        <div className="flex flex-wrap items-center justify-between gap-x-5 gap-y-2">
          <div className="flex flex-wrap items-center gap-x-5 gap-y-1 text-sm">
            <span className="font-bold text-black">{headerBar.title}</span>
            <span className="text-zinc-800">
              {Math.max(headerBar.memberCount, leaderboard.length).toLocaleString()} members
            </span>
            <span className="text-zinc-800">
              {headerBar.commentCount.toLocaleString()} comments
            </span>
            <span className="font-semibold text-zinc-900">{dailyPct}% daily</span>
            <span className="font-extrabold uppercase tracking-wide text-green-600">
              {fmtUsdc(pool.totalBalanceMicroUsdc)} PRIZE POOL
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
              className="cursor-pointer border-2 border-zinc-900 bg-white px-2.5 py-1 text-xs font-bold text-zinc-900 shadow-[2px_2px_0_#18181b] hover:bg-zinc-100"
            >
              🏆 Top {pool.topN} ({leaderboard.length})
            </button>
            <button
              type="button"
              onClick={() => setActiveTab(activeTab === "claim" ? "none" : "claim")}
              className="cursor-pointer border-2 border-zinc-900 bg-amber-200 px-2.5 py-1 text-xs font-black text-zinc-900 shadow-[2px_2px_0_#18181b] hover:bg-amber-300"
            >
              💸 Collect{myPoolAccrued > BigInt(0) ? ` (${fmtUsdc(myPoolAccrued)})` : ""}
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
              {fmtUsdc(pool.totalBalanceMicroUsdc)}{" "}
              <span className="text-xs font-bold text-zinc-600">USDC</span>
            </span>
            <span className="text-xs font-semibold text-zinc-700">
              <strong className="text-zinc-900">{dailyPct}%/day</strong> (
              {fmtUsdc(pool.dailyPayoutMicroUsdc)}/day) →{" "}
              <strong className="text-zinc-900">Top {pool.topN}</strong> commenters
            </span>
            <span className="inline-flex items-center gap-1.5 text-[11px] text-zinc-600">
              <span className="rounded border border-zinc-300 bg-white px-1.5 py-0.5 font-mono">
                SOL {fmtUsdc(pool.solanaBalanceMicroUsdc)}
              </span>
              <span className="rounded border border-zinc-300 bg-white px-1.5 py-0.5 font-mono">
                ETH {fmtUsdc(pool.ethBalanceMicroUsdc)}
              </span>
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
              className="cursor-pointer border-2 border-zinc-900 bg-white px-3 py-1.5 text-xs font-bold text-zinc-900 shadow-[2px_2px_0_#18181b] hover:bg-zinc-100"
            >
              🏆 Top {pool.topN} ({leaderboard.length})
            </button>
            <button
              type="button"
              onClick={() => setActiveTab(activeTab === "claim" ? "none" : "claim")}
              className="cursor-pointer border-2 border-zinc-900 bg-amber-200 px-3 py-1.5 text-xs font-black text-zinc-900 shadow-[2px_2px_0_#18181b] hover:bg-amber-300"
            >
              💸 Collect{myPoolAccrued > BigInt(0) ? ` (${fmtUsdc(myPoolAccrued)})` : ""}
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
                Daily 1% payouts activate once a pool reaches $100 USDC (1/{pool.topN}th of 1% per Top {pool.topN} commenter; unused slots stay in the pool).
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
              disabled={donateBusy}
              onClick={handleWalletDonate}
              className="cursor-pointer border-2 border-zinc-900 bg-emerald-600 px-3 py-1 font-black text-white hover:bg-emerald-700 disabled:opacity-50"
            >
              {donateBusy
                ? "Processing…"
                : `Send $${donateAmount || "0"} ${donateChain === "solana" ? "USDC-SOL" : "USDC-ETH"}`}
            </button>
          </div>

          {/* Direct deposit address + manual tx hash verification */}
          <div className="mt-3 rounded border border-zinc-200 bg-zinc-50 p-2.5">
            <p className="text-[11px] font-semibold text-zinc-700">
              {donateChain === "solana" ? (
                <>
                  Solana USDC Reserve Address:{" "}
                  <code className="break-all rounded bg-white px-1 py-0.5 font-mono text-zinc-900">
                    {pool.solanaDepositOwner}
                  </code>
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
                  Ethereum USDC treasury vault address not configured yet (set NEXT_PUBLIC_ETH_PRIZE_TREASURY_ADDRESS). Solana USDC donations are live now!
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
                className="min-w-[240px] flex-1 rounded border border-zinc-300 bg-white px-2 py-1 font-mono text-[11px] text-zinc-900"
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
                    +{fmtUsdc(d.amountMicroUsdc)} ({d.chain === "solana" ? "SOL" : "ETH"})
                    {d.donorUsername ? ` by @${d.donorUsername}` : ""}
                  </span>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Top 30 Commenters Leaderboard Drawer */}
      {activeTab === "leaderboard" && (
        <div className="mt-3 rounded border-2 border-zinc-900 bg-white p-3.5 text-xs shadow-[3px_3px_0_#18181b]">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <p className="font-bold text-zinc-900">
              Top {pool.topN} Commenters — 1/{pool.topN}th of {dailyPct}% Daily Each (
              {fmtUsdc(BigInt(pool.dailyPayoutMicroUsdc) / BigInt(Math.max(1, pool.topN)))}/day per slot)
            </p>
            <span className="text-[11px] text-zinc-500">
              {BigInt(pool.totalBalanceMicroUsdc) < BigInt(100_000_000)
                ? `Needs $100.00 USDC to activate daily payouts (${fmtUsdc(pool.totalBalanceMicroUsdc)} / $100.00)`
                : leaderboard.length < pool.topN
                  ? `${leaderboard.length}/${pool.topN} slots filled — remaining stays in pool`
                  : `All ${pool.topN}/${pool.topN} slots filled (${fmtUsdc(pool.dailyPayoutMicroUsdc)}/day total)`}
            </span>
          </div>

          {leaderboard.length === 0 ? (
            <p className="py-3 text-zinc-500">
              No commenters ranked yet — post the first comment below to claim #1!
            </p>
          ) : (
            <div className="max-h-72 overflow-y-auto">
              <table className="w-full border-collapse text-left">
                <thead>
                  <tr className="border-b-2 border-zinc-900 text-[11px] uppercase text-zinc-500">
                    <th className="py-1 pr-2">#</th>
                    <th className="py-1 pr-2">Commenter</th>
                    <th className="py-1 pr-2 text-right">Score</th>
                    <th className="py-1 pr-2 text-right">Share</th>
                    <th className="py-1 pr-2 text-right">Est. Daily</th>
                    <th className="py-1 text-right">Payout Rail</th>
                  </tr>
                </thead>
                <tbody>
                  {leaderboard.map((row) => (
                    <tr
                      key={row.userId}
                      className="border-b border-zinc-100 hover:bg-zinc-50"
                    >
                      <td className="py-1.5 pr-2 font-mono font-bold text-zinc-700">
                        {row.rank}
                      </td>
                      <td className="py-1.5 pr-2 font-semibold text-zinc-900">
                        {row.username ? `@${row.username}` : `user_${row.userId.slice(0, 6)}`}
                        <span className="ml-1.5 text-[10px] font-normal text-zinc-500">
                          ({row.commentCount} {row.commentCount === 1 ? "comment" : "comments"})
                        </span>
                      </td>
                      <td className="py-1.5 pr-2 text-right font-mono font-bold">
                        {row.score}
                      </td>
                      <td className="py-1.5 pr-2 text-right font-mono text-zinc-700">
                        {(row.shareBps / 100).toFixed(2)}%
                      </td>
                      <td className="py-1.5 pr-2 text-right font-mono font-bold text-emerald-700">
                        {fmtUsdc(row.projectedDailyMicroUsdc)}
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
        </div>
      )}

      {/* Collect Rewards & Payout Chain Choice Drawer */}
      {activeTab === "claim" && (
        <div className="mt-3 rounded border-2 border-zinc-900 bg-white p-3.5 text-xs shadow-[3px_3px_0_#18181b]">
          {!authenticated ? (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="font-semibold text-zinc-700">
                Sign in to choose your reward chain (USDC on Solana or Ethereum) and collect your Top {pool.topN} earnings.
              </p>
              <button
                type="button"
                onClick={() => login()}
                className="cursor-pointer border-2 border-zinc-900 bg-zinc-900 px-3 py-1 font-bold text-white"
              >
                Sign in
              </button>
            </div>
          ) : (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <p className="font-bold text-zinc-900">
                    Your Rewards on this Pool:{" "}
                    <span className="text-emerald-700">
                      {fmtUsdc(me?.poolAccruedMicroUsdc ?? "0")} claimable
                    </span>
                    {me?.poolClaimedMicroUsdc && BigInt(me.poolClaimedMicroUsdc) > BigInt(0) ? (
                      <span className="ml-2 text-zinc-500">
                        ({fmtUsdc(me.poolClaimedMicroUsdc)} already claimed)
                      </span>
                    ) : null}
                  </p>
                  <p className="text-[11px] text-zinc-500">
                    {me?.myRank
                      ? `Currently ranked #${me.myRank} in Top ${pool.topN} on this thread.`
                      : `Comment & earn upvotes on this thread to enter the Top ${pool.topN}!`}{" "}
                    Rewards stack across all days &amp; domains (min claim: $1 USDC on Solana, $10 USDC on Ethereum).
                  </p>
                </div>

                <div className="inline-flex overflow-hidden rounded border-2 border-zinc-900">
                  <button
                    type="button"
                    onClick={() => setPayoutChain("solana")}
                    className={`cursor-pointer px-3 py-1 font-bold ${
                      payoutChain === "solana"
                        ? "bg-zinc-900 text-white"
                        : "bg-white text-zinc-800 hover:bg-zinc-100"
                    }`}
                  >
                    Collect USDC (Solana)
                  </button>
                  <button
                    type="button"
                    onClick={() => setPayoutChain("ethereum")}
                    className={`cursor-pointer px-3 py-1 font-bold ${
                      payoutChain === "ethereum"
                        ? "bg-zinc-900 text-white"
                        : "bg-white text-zinc-800 hover:bg-zinc-100"
                    }`}
                  >
                    Collect USDC (Ethereum)
                  </button>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="text"
                  value={payoutChain === "ethereum" ? ethDest : solDest}
                  onChange={(e) =>
                    payoutChain === "ethereum"
                      ? setEthDest(e.target.value)
                      : setSolDest(e.target.value)
                  }
                  placeholder={
                    payoutChain === "ethereum"
                      ? "Your Ethereum 0x... wallet address"
                      : "Your Solana wallet address"
                  }
                  className="min-w-[260px] flex-1 rounded border-2 border-zinc-900 px-2.5 py-1 font-mono text-[11px] text-zinc-900"
                />
                <button
                  type="button"
                  disabled={claimBusy}
                  onClick={handleSavePayoutPref}
                  className="cursor-pointer border-2 border-zinc-900 bg-white px-3 py-1 font-bold text-zinc-900 hover:bg-zinc-100 disabled:opacity-50"
                >
                  Save Preference
                </button>
                <button
                  type="button"
                  disabled={claimBusy || myPoolAccrued <= BigInt(0)}
                  onClick={handleClaim}
                  className="cursor-pointer border-2 border-zinc-900 bg-emerald-600 px-3 py-1 font-black text-white hover:bg-emerald-700 disabled:opacity-50"
                >
                  {claimBusy
                    ? "Claiming…"
                    : `Claim ${fmtUsdc(myPoolAccrued)} (${payoutChain === "ethereum" ? "ETH" : "SOL"})`}
                </button>
              </div>

              {claimMsg && (
                <p className="font-semibold text-emerald-700">{claimMsg}</p>
              )}
              {claimErr && (
                <p className="font-semibold text-red-700">{claimErr}</p>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
