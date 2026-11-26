"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { useAppAuth } from "@/components/app-auth-context";
import { PrizePoolPanel } from "@/components/prize-pool-panel";
import type { PayoutChain, PrizePoolTopicType } from "@/lib/prize-pools/config";

type PoolRow = {
  id: string;
  topicType: PrizePoolTopicType;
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
  donationCount: number;
  distributionCount: number;
};

type PoolsApiResponse = {
  summary: {
    poolCount: number;
    totalTvlMicroUsdc: string;
    totalSolanaMicroUsdc: string;
    totalEthMicroUsdc: string;
    totalDistributedMicroUsdc: string;
  };
  pools: PoolRow[];
  me: {
    userId: string;
    walletAddress: string | null;
    ethWalletAddress: string | null;
    preferredPayoutChain: string;
    accruedMicroUsdc: string;
    claimedMicroUsdc: string;
    onchainClaimableMicroUsdc?: string;
  } | null;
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

function topicHref(pool: PoolRow): string {
  switch (pool.topicType) {
    case "domain":
      return `/thread/${encodeURIComponent(pool.topicKey)}`;
    case "meme":
      return `/memes?meme=${encodeURIComponent(pool.topicKey)}`;
    case "market":
      return `/markets?ticker=${encodeURIComponent(pool.topicKey)}`;
    case "podcast":
      return `/podcasts?id=${encodeURIComponent(pool.topicKey)}`;
    case "star":
      return `/stars?oid=${encodeURIComponent(pool.topicKey)}`;
    case "place": {
      const [lat, lng] = pool.topicKey.split(",");
      return lat && lng
        ? `/locations?lat=${encodeURIComponent(lat)}&lng=${encodeURIComponent(lng)}`
        : "/locations";
    }
    case "tx": {
      const [chainId, hash] = pool.topicKey.split(":");
      return chainId && hash
        ? `/txs?chain=${encodeURIComponent(chainId)}&hash=${encodeURIComponent(hash)}`
        : "/txs";
    }
    default:
      return "/";
  }
}

const TOPIC_FILTERS: Array<{ key: "" | PrizePoolTopicType; label: string }> = [
  { key: "", label: "All Pools" },
  { key: "domain", label: "🌐 Domains" },
  { key: "meme", label: "🤣 Memes" },
  { key: "place", label: "📍 Places" },
  { key: "market", label: "📈 Markets" },
  { key: "podcast", label: "📻 Podcasts" },
  { key: "star", label: "✨ Stars" },
  { key: "tx", label: "💸 Txs" },
  { key: "topic", label: "💬 Topics" },
];

export function PoolsExplorerClient() {
  const { authenticated, login, getAccessToken } = useAppAuth();
  const [filterType, setFilterType] = useState<"" | PrizePoolTopicType>("");
  const [data, setData] = useState<PoolsApiResponse | null>(null);
  const [loading, setLoading] = useState(true);

  // Quick-launch any domain or topic pool
  const [launchType, setLaunchType] = useState<PrizePoolTopicType>("domain");
  const [launchKey, setLaunchKey] = useState("");
  const [activePool, setActivePool] = useState<{
    topicType: PrizePoolTopicType;
    topicKey: string;
    label: string;
  } | null>(null);

  // Global claim across all pools
  const [claimChain, setClaimChain] = useState<PayoutChain>("solana");
  const [claimBusy, setClaimBusy] = useState(false);
  const [claimStatus, setClaimStatus] = useState<string | null>(null);

  const loadPools = useCallback(async () => {
    setLoading(true);
    try {
      const headers: HeadersInit = {};
      if (authenticated) {
        const token = await getAccessToken().catch(() => null);
        if (token) headers.Authorization = `Bearer ${token}`;
      }
      const qs = filterType ? `?topicType=${encodeURIComponent(filterType)}` : "";
      const res = await fetch(`/api/pools${qs}`, { headers, cache: "no-store" });
      if (!res.ok) return;
      const json = (await res.json()) as PoolsApiResponse;
      setData(json);
      if (json.me) {
        const pref: PayoutChain =
          json.me.preferredPayoutChain === "ethereum" ? "ethereum" : "solana";
        setClaimChain(pref);
      }
    } finally {
      setLoading(false);
    }
  }, [authenticated, filterType, getAccessToken]);

  useEffect(() => {
    void loadPools();
  }, [loadPools]);

  const verifiedClaimAddr =
    claimChain === "ethereum"
      ? data?.me?.ethWalletAddress?.trim() || ""
      : data?.me?.walletAddress?.trim() || "";

  async function handleClaimAll() {
    if (!authenticated) {
      login();
      return;
    }
    if (!verifiedClaimAddr) {
      setClaimStatus(
        `Link and verify your ${claimChain === "ethereum" ? "Ethereum" : "Solana"} wallet via Privy first before claiming.`
      );
      return;
    }
    setClaimStatus(null);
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
          chain: claimChain,
          destinationAddress: verifiedClaimAddr,
        }),
      });
      const j = (await res.json().catch(() => ({}))) as {
        error?: string;
        claimedMicroUsdc?: string;
        txHash?: string;
      };
      if (!res.ok) throw new Error(j.error || "Claim failed.");
      setClaimStatus(
        `Claimed ${fmtUsdc(j.claimedMicroUsdc ?? "0")} on ${claimChain === "ethereum" ? "Ethereum" : "Solana"}! Tx: ${j.txHash ?? ""}`
      );
      await loadPools();
    } catch (err) {
      setClaimStatus(err instanceof Error ? err.message : "Claim failed.");
    } finally {
      setClaimBusy(false);
    }
  }

  const accruedAll = BigInt(data?.me?.accruedMicroUsdc ?? "0");
  const onchainClaimableAll = BigInt(data?.me?.onchainClaimableMicroUsdc ?? "0");

  return (
    <div className="space-y-4">
      {/* Intro & Global TVL Stats */}
      <div className="card">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h1 className="info-heading text-lg">
              💰 Multi-Splitter USDC Prize Pools
            </h1>
            <p className="info-text mt-1">
              Every domain name and discussion topic gets a USDC prize pool.{" "}
              <strong className="font-semibold">1% of each pool distributes daily</strong>{" "}
              to the <strong className="font-semibold">Top 30 commenters</strong> via the
              constant-time Multi-Splitter. Donate or collect rewards in{" "}
              <strong className="font-semibold">USDC (Solana)</strong> or{" "}
              <strong className="font-semibold">USDC (Ethereum)</strong>.
            </p>
          </div>
          {data && (
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              <div className="rounded border-2 border-zinc-900 bg-emerald-50 px-3 py-2">
                <p className="text-[10px] font-bold uppercase text-zinc-500">Total USDC Pools</p>
                <p className="text-base font-black text-emerald-700">
                  {fmtUsdc(data.summary.totalTvlMicroUsdc)}
                </p>
              </div>
              <div className="rounded border-2 border-zinc-900 bg-white px-3 py-2">
                <p className="text-[10px] font-bold uppercase text-zinc-500">USDC (Solana)</p>
                <p className="text-base font-black text-zinc-900">
                  {fmtUsdc(data.summary.totalSolanaMicroUsdc)}
                </p>
              </div>
              <div className="rounded border-2 border-zinc-900 bg-white px-3 py-2">
                <p className="text-[10px] font-bold uppercase text-zinc-500">USDC (Ethereum)</p>
                <p className="text-base font-black text-zinc-900">
                  {fmtUsdc(data.summary.totalEthMicroUsdc)}
                </p>
              </div>
              <div className="rounded border-2 border-zinc-900 bg-amber-50 px-3 py-2">
                <p className="text-[10px] font-bold uppercase text-zinc-500">Total Paid Out</p>
                <p className="text-base font-black text-amber-800">
                  {fmtUsdc(data.summary.totalDistributedMicroUsdc)}
                </p>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* My Rewards Banner */}
      <div className="card !bg-amber-50">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <p className="text-xs font-black uppercase tracking-wider text-zinc-700">
              Your Accrued Commenter Rewards (All Pools)
            </p>
            <p className="mt-0.5 text-lg font-black text-emerald-700">
              {authenticated ? `${fmtUsdc(accruedAll)} USDC claimable` : "Sign in to view & collect rewards"}
            </p>
            {authenticated && onchainClaimableAll > BigInt(0) && (
              <p className="mt-0.5 text-xs font-semibold text-indigo-700">
                + {fmtUsdc(onchainClaimableAll)} USDC claimable directly from on-chain Multi-Splitter
                vaults
              </p>
            )}
          </div>
          {!authenticated ? (
            <button
              type="button"
              onClick={() => login()}
              className="cursor-pointer border-2 border-zinc-900 bg-zinc-900 px-4 py-1.5 text-xs font-bold text-white"
            >
              Sign in with Solana or Ethereum
            </button>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              <div className="inline-flex overflow-hidden rounded border-2 border-zinc-900 text-xs">
                <button
                  type="button"
                  onClick={() => setClaimChain("solana")}
                  className={`cursor-pointer px-2.5 py-1 font-bold ${
                    claimChain === "solana"
                      ? "bg-zinc-900 text-white"
                      : "bg-white text-zinc-900"
                  }`}
                >
                  USDC-SOL
                </button>
                <button
                  type="button"
                  onClick={() => setClaimChain("ethereum")}
                  className={`cursor-pointer px-2.5 py-1 font-bold ${
                    claimChain === "ethereum"
                      ? "bg-zinc-900 text-white"
                      : "bg-white text-zinc-900"
                  }`}
                >
                  USDC-ETH
                </button>
              </div>
              {verifiedClaimAddr ? (
                <span
                  title={verifiedClaimAddr}
                  className="max-w-[260px] truncate rounded border-2 border-zinc-900 bg-white px-2.5 py-1 font-mono text-xs text-zinc-900"
                >
                  {verifiedClaimAddr}
                </span>
              ) : (
                <span className="rounded border border-amber-600 bg-amber-100 px-2.5 py-1 text-xs font-semibold text-amber-950">
                  Link &amp; verify a {claimChain === "ethereum" ? "Ethereum" : "Solana"} wallet in
                  Privy to claim
                </span>
              )}
              <button
                type="button"
                disabled={claimBusy || accruedAll <= BigInt(0) || !verifiedClaimAddr}
                onClick={handleClaimAll}
                className="cursor-pointer border-2 border-zinc-900 bg-emerald-600 px-3 py-1 text-xs font-black text-white hover:bg-emerald-700 disabled:opacity-50"
              >
                {claimBusy ? "Claiming…" : `Claim All (${claimChain === "ethereum" ? "ETH" : "SOL"})`}
              </button>
            </div>
          )}
        </div>
        {claimStatus && (
          <p className="mt-2 text-xs font-semibold text-zinc-800">{claimStatus}</p>
        )}
      </div>

      {/* Fund Any Domain or Topic Launcher */}
      <div className="card">
        <p className="mb-2 text-xs font-black uppercase tracking-wider text-zinc-700">
          Open or Fund Any Domain / Topic Pool
        </p>
        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            const k = launchKey.trim();
            if (!k) return;
            setActivePool({ topicType: launchType, topicKey: k, label: k });
          }}
        >
          <select
            value={launchType}
            onChange={(e) => setLaunchType(e.target.value as PrizePoolTopicType)}
            className="rounded border-2 border-zinc-900 bg-white px-2.5 py-1.5 text-xs font-bold text-zinc-900"
          >
            <option value="domain">Domain (e.g. x.com)</option>
            <option value="topic">Custom Discussion Topic</option>
            <option value="market">Market Ticker</option>
            <option value="star">Star OID</option>
            <option value="podcast">Podcast ID</option>
            <option value="meme">Meme ID</option>
            <option value="place">Map Place Key</option>
            <option value="tx">Tx (chainId:hash)</option>
          </select>
          <input
            type="text"
            value={launchKey}
            onChange={(e) => setLaunchKey(e.target.value)}
            placeholder={
              launchType === "domain"
                ? "Enter any hostname (e.g. x.com, github.com, cnn.com)"
                : "Enter topic key or ID…"
            }
            className="min-w-[240px] flex-1 rounded border-2 border-zinc-900 bg-white px-3 py-1.5 text-xs text-zinc-900"
          />
          <button
            type="submit"
            className="cursor-pointer border-2 border-zinc-900 bg-zinc-900 px-4 py-1.5 text-xs font-black text-white hover:bg-zinc-800"
          >
            Open Pool
          </button>
        </form>

        {activePool && (
          <div className="mt-3">
            <PrizePoolPanel
              key={`${activePool.topicType}:${activePool.topicKey}`}
              topicType={activePool.topicType}
              topicKey={activePool.topicKey}
              label={activePool.label}
            />
          </div>
        )}
      </div>

      {/* Filter Tabs + Active Pools Table */}
      <div className="card">
        <div className="mb-3 flex flex-wrap gap-1.5">
          {TOPIC_FILTERS.map((f) => (
            <button
              key={f.key || "all"}
              type="button"
              onClick={() => setFilterType(f.key)}
              className={`cursor-pointer rounded border-2 px-2.5 py-1 text-xs font-bold ${
                filterType === f.key
                  ? "border-zinc-900 bg-zinc-900 text-white"
                  : "border-zinc-300 bg-white text-zinc-800 hover:border-zinc-900"
              }`}
            >
              {f.label}
            </button>
          ))}
        </div>

        {loading ? (
          <p className="py-6 text-center text-xs text-zinc-500">Loading pools…</p>
        ) : !data || data.pools.length === 0 ? (
          <p className="py-6 text-center text-xs text-zinc-500">
            No funded pools in this category yet — open any domain or topic above to start the first USDC prize pool!
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b-2 border-zinc-900 text-[11px] uppercase text-zinc-500">
                  <th className="py-2 pr-3">Pool</th>
                  <th className="py-2 pr-3">Type</th>
                  <th className="py-2 pr-3 text-right">Total USDC</th>
                  <th className="py-2 pr-3 text-right">SOL / ETH Split</th>
                  <th className="py-2 pr-3 text-right">1% Daily Payout</th>
                  <th className="py-2 pr-3 text-right">Paid Out</th>
                  <th className="py-2 text-right">Action</th>
                </tr>
              </thead>
              <tbody>
                {data.pools.map((p) => (
                  <tr key={p.id} className="border-b border-zinc-200 hover:bg-zinc-50">
                    <td className="py-2 pr-3 font-bold text-zinc-900">
                      <Link href={topicHref(p)} className="underline hover:text-blue-700">
                        {p.label}
                      </Link>
                    </td>
                    <td className="py-2 pr-3 uppercase text-[10px] font-bold text-zinc-500">
                      {p.topicType}
                    </td>
                    <td className="py-2 pr-3 text-right font-mono font-black text-emerald-700">
                      {fmtUsdc(p.totalBalanceMicroUsdc)}
                    </td>
                    <td className="py-2 pr-3 text-right font-mono text-[11px] text-zinc-600">
                      {fmtUsdc(p.solanaBalanceMicroUsdc)} / {fmtUsdc(p.ethBalanceMicroUsdc)}
                    </td>
                    <td className="py-2 pr-3 text-right font-mono font-bold text-zinc-900">
                      {fmtUsdc(p.dailyPayoutMicroUsdc)}/day
                    </td>
                    <td className="py-2 pr-3 text-right font-mono text-zinc-600">
                      {fmtUsdc(p.totalDistributedMicroUsdc)}
                    </td>
                    <td className="py-2 text-right">
                      <button
                        type="button"
                        onClick={() =>
                          setActivePool({
                            topicType: p.topicType,
                            topicKey: p.topicKey,
                            label: p.label,
                          })
                        }
                        className="cursor-pointer rounded border border-zinc-900 bg-emerald-100 px-2 py-0.5 text-[11px] font-bold text-emerald-900 hover:bg-emerald-200"
                      >
                        Donate / View
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
