"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { useAppAuth } from "@/components/app-auth-context";
import { PrizePoolPanel } from "@/components/prize-pool-panel";
import { formatMicroUsdc, topicHref } from "@/lib/format";
import type { PrizePoolTopicType } from "@/lib/prize-pools/config";

export type InitialActivePool = {
  topicType: PrizePoolTopicType;
  topicKey: string;
  label: string;
  scope?: "page" | "domain";
  pageUrl?: string;
  domainHost?: string;
  defaultOpenDonate?: boolean;
};

type LauncherType = PrizePoolTopicType | "page";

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
  } | null;
};

const TOPIC_FILTERS: Array<{ key: "" | PrizePoolTopicType; label: string }> = [
  { key: "", label: "All Pools" },
  { key: "domain", label: "🌐 Domains" },
  { key: "meme", label: "🤣 Memes" },
  { key: "place", label: "📍 Places" },
  { key: "market", label: "📈 Markets" },
  { key: "podcast", label: "📻 Podcasts" },
  { key: "star", label: "✨ Stars" },
  { key: "tx", label: "💸 Txs" },
  { key: "topic", label: "📄 Pages & Topics" },
];

export function PoolsExplorerClient({
  initialPool = null,
}: {
  initialPool?: InitialActivePool | null;
}) {
  const router = useRouter();
  const { authenticated, login, getAccessToken } = useAppAuth();
  const [filterType, setFilterType] = useState<"" | PrizePoolTopicType>("");
  const [data, setData] = useState<PoolsApiResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Quick-launch any page URL, domain, or topic pool
  const [launchType, setLaunchType] = useState<LauncherType>(
    initialPool?.scope === "page" ? "page" : initialPool?.topicType ?? "domain"
  );
  const [launchKey, setLaunchKey] = useState(initialPool?.label ?? "");
  const [activePool, setActivePool] = useState<InitialActivePool | null>(initialPool);

  const loadPools = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const headers: HeadersInit = {};
      if (authenticated) {
        const token = await getAccessToken().catch(() => null);
        if (token) headers.Authorization = `Bearer ${token}`;
      }
      const qs = filterType ? `?topicType=${encodeURIComponent(filterType)}` : "";
      const res = await fetch(`/api/pools${qs}`, { headers, cache: "no-store" });
      const json = (await res.json().catch(() => null)) as
        | (PoolsApiResponse & { error?: string })
        | null;
      if (!res.ok || !json) {
        setLoadError(json?.error || `Could not load prize pools (${res.status}).`);
        return;
      }
      setData(json);
    } catch {
      setLoadError("Network error while loading prize pools.");
    } finally {
      setLoading(false);
    }
  }, [authenticated, filterType, getAccessToken]);

  useEffect(() => {
    void loadPools();
  }, [loadPools]);

  const accruedAll = BigInt(data?.me?.accruedMicroUsdc ?? "0");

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
              constant-time Multi-Splitter. Fund or collect rewards in{" "}
              <strong className="font-semibold">USDC (Solana)</strong> or{" "}
              <strong className="font-semibold">USDC (Ethereum)</strong>.
            </p>
            <p className="mt-1.5 text-[11px] text-zinc-600">
              No purchase necessary to compete. Pool contributions are non-refundable and are not
              tax-deductible charitable donations (Unstoppable Code LLC is a for-profit Wyoming
              LLC).{" "}
              <Link
                href="/terms#prize-pools"
                className="font-semibold underline underline-offset-2 hover:text-zinc-900"
              >
                Read Official Prize Pool Rules &amp; Terms →
              </Link>
            </p>
          </div>
          {data && (
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              <div className="rounded border-2 border-zinc-900 bg-emerald-50 px-3 py-2">
                <p className="text-[10px] font-bold uppercase text-zinc-500">Total USDC Pools</p>
                <p className="text-base font-black text-emerald-700">
                  {formatMicroUsdc(data.summary.totalTvlMicroUsdc)}
                </p>
              </div>
              <div className="rounded border-2 border-zinc-900 bg-white px-3 py-2">
                <p className="text-[10px] font-bold uppercase text-zinc-500">USDC (Solana)</p>
                <p className="text-base font-black text-zinc-900">
                  {formatMicroUsdc(data.summary.totalSolanaMicroUsdc)}
                </p>
              </div>
              <div className="rounded border-2 border-zinc-900 bg-white px-3 py-2">
                <p className="text-[10px] font-bold uppercase text-zinc-500">USDC (Ethereum)</p>
                <p className="text-base font-black text-zinc-900">
                  {formatMicroUsdc(data.summary.totalEthMicroUsdc)}
                </p>
              </div>
              <div className="rounded border-2 border-zinc-900 bg-amber-50 px-3 py-2">
                <p className="text-[10px] font-bold uppercase text-zinc-500">Total Paid Out</p>
                <p className="text-base font-black text-amber-800">
                  {formatMicroUsdc(data.summary.totalDistributedMicroUsdc)}
                </p>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* My Rewards Banner (routes to Profile -> Comment Earnings -> Collect) */}
      <div className="card !bg-amber-50">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <p className="text-xs font-black uppercase tracking-wider text-zinc-700">
              Your Accrued Commenter Rewards (All Pools)
            </p>
            <p className="mt-0.5 text-lg font-black text-emerald-700">
              {authenticated
                ? `${formatMicroUsdc(accruedAll)} USDC claimable`
                : "Sign in to view & collect rewards"}
            </p>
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
            <Link
              href="/profile#collect"
              className="border-2 border-zinc-900 bg-amber-300 px-4 py-1.5 text-xs font-black text-zinc-900 shadow-[2px_2px_0_#18181b] hover:bg-amber-400"
            >
              💸 Collect in Profile →
            </Link>
          )}
        </div>
      </div>

      {/* Fund Any Page, Domain, or Topic Launcher */}
      <div className="card">
        <p className="mb-2 text-xs font-black uppercase tracking-wider text-zinc-700">
          Open or Fund Any Page / Domain / Topic Pool
        </p>
        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            const k = launchKey.trim();
            if (!k) return;
            if (launchType === "page") {
              const withProto = /^https?:\/\//i.test(k) ? k : `https://${k}`;
              router.push(`/pools?scope=page&url=${encodeURIComponent(withProto)}&donate=1`);
              return;
            }
            if (launchType === "domain") {
              router.push(`/pools?scope=domain&domain=${encodeURIComponent(k)}&donate=1`);
              return;
            }
            setActivePool({
              topicType: launchType,
              topicKey: k,
              label: k,
              defaultOpenDonate: true,
            });
          }}
        >
          <select
            value={launchType}
            onChange={(e) => setLaunchType(e.target.value as LauncherType)}
            className="rounded border-2 border-zinc-900 bg-white px-2.5 py-1.5 text-xs font-bold text-zinc-900"
          >
            <option value="domain">Domain (entire site, e.g. x.com)</option>
            <option value="page">Page URL (exact webpage)</option>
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
              launchType === "page"
                ? "Enter exact page URL (e.g. https://example.com/post/123)"
                : launchType === "domain"
                  ? "Enter any hostname (e.g. x.com, github.com, cnn.com)"
                  : "Enter topic key or ID…"
            }
            className="min-w-0 w-full flex-1 rounded border-2 border-zinc-900 bg-white px-3 py-1.5 text-xs text-zinc-900 sm:min-w-[240px]"
          />
          <button
            type="submit"
            className="cursor-pointer border-2 border-zinc-900 bg-zinc-900 px-4 py-1.5 text-xs font-black text-white hover:bg-zinc-800"
          >
            Open Pool
          </button>
        </form>

        {activePool && (
          <div className="mt-3 space-y-2">
            {(activePool.scope === "page" || activePool.scope === "domain") && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded border-2 border-zinc-900 bg-emerald-50 px-3 py-2 text-xs">
                <div className="min-w-0">
                  <span className="font-black uppercase tracking-wider text-emerald-900">
                    {activePool.scope === "page"
                      ? "📄 Page Prize Pool (this exact URL)"
                      : "🌐 Domain Prize Pool (entire domain)"}
                  </span>
                  <p className="truncate font-mono text-[11px] text-zinc-700" title={activePool.label}>
                    {activePool.label}
                  </p>
                </div>
                {activePool.pageUrl && activePool.domainHost && (
                  <div className="flex items-center gap-1.5 shrink-0">
                    <Link
                      href={`/pools?scope=page&url=${encodeURIComponent(activePool.pageUrl)}&donate=1`}
                      className={`rounded border px-2.5 py-1 text-[11px] font-bold ${
                        activePool.scope === "page"
                          ? "border-zinc-900 bg-zinc-900 text-white"
                          : "border-zinc-400 bg-white text-zinc-800 hover:border-zinc-900"
                      }`}
                    >
                      1. This Page
                    </Link>
                    <Link
                      href={`/pools?scope=domain&domain=${encodeURIComponent(activePool.domainHost)}&url=${encodeURIComponent(activePool.pageUrl)}&donate=1`}
                      className={`rounded border px-2.5 py-1 text-[11px] font-bold ${
                        activePool.scope === "domain"
                          ? "border-zinc-900 bg-zinc-900 text-white"
                          : "border-zinc-400 bg-white text-zinc-800 hover:border-zinc-900"
                      }`}
                    >
                      2. This Domain
                    </Link>
                  </div>
                )}
              </div>
            )}
            <PrizePoolPanel
              key={`${activePool.topicType}:${activePool.topicKey}`}
              topicType={activePool.topicType}
              topicKey={activePool.topicKey}
              label={activePool.label}
              defaultOpenDonate={activePool.defaultOpenDonate}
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
        ) : loadError ? (
          <div className="py-6 text-center space-y-2">
            <p className="text-xs font-semibold text-red-700">{loadError}</p>
            <button
              type="button"
              onClick={() => void loadPools()}
              className="cursor-pointer rounded border-2 border-zinc-900 bg-white px-3 py-1 text-xs font-bold text-zinc-900 hover:bg-zinc-100"
            >
              Retry
            </button>
          </div>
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
                      <Link href={topicHref(p.topicType, p.topicKey)} className="underline hover:text-blue-700">
                        {p.label}
                      </Link>
                    </td>
                    <td className="py-2 pr-3 uppercase text-[10px] font-bold text-zinc-500">
                      {p.topicType}
                    </td>
                    <td className="py-2 pr-3 text-right font-mono font-black text-emerald-700">
                      {formatMicroUsdc(p.totalBalanceMicroUsdc)}
                    </td>
                    <td className="py-2 pr-3 text-right font-mono text-[11px] text-zinc-600">
                      {formatMicroUsdc(p.solanaBalanceMicroUsdc)} / {formatMicroUsdc(p.ethBalanceMicroUsdc)}
                    </td>
                    <td className="py-2 pr-3 text-right font-mono font-bold text-zinc-900">
                      {formatMicroUsdc(p.dailyPayoutMicroUsdc)}/day
                    </td>
                    <td className="py-2 pr-3 text-right font-mono text-zinc-600">
                      {formatMicroUsdc(p.totalDistributedMicroUsdc)}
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
