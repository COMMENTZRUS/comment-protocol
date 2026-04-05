"use client";

import { useEffect, useState } from "react";

type TxDetail = {
  chainId: number;
  hash: string;
  from: string;
  to: string | null;
  valueLabel: string;
  blockNumber: number | null;
  status: "success" | "failed" | "pending" | "unknown";
  gasUsed: string | null;
  isContractCreation: boolean;
  explorerUrl: string | null;
};

function shortAddr(a: string): string {
  if (!a || a.length < 12) return a;
  return `${a.slice(0, 8)}…${a.slice(-6)}`;
}

export function TxsDetailPanel({
  chainId,
  txHash,
}: {
  chainId: number;
  txHash: string;
}) {
  const [data, setData] = useState<TxDetail | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!txHash) {
      setData(null);
      setErr(null);
      return;
    }
    let active = true;
    setLoading(true);
    setErr(null);
    void (async () => {
      try {
        const res = await fetch(
          `/api/txs/detail?chainId=${chainId}&hash=${encodeURIComponent(txHash)}`,
          { cache: "no-store" }
        );
        const j = (await res.json()) as TxDetail & { error?: string };
        if (!active) return;
        if (!res.ok) {
          setData(null);
          setErr(j.error ?? "Could not load transaction");
          return;
        }
        setData(j);
      } catch {
        if (active) {
          setData(null);
          setErr("Network error");
        }
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [chainId, txHash]);

  if (!txHash) {
    return (
      <p className="text-sm text-zinc-500">
        Enter a transaction hash and chain, then load to fetch live RPC data.
      </p>
    );
  }

  if (loading) {
    return (
      <div className="h-40 animate-pulse border-2 border-zinc-700 bg-zinc-900/40" />
    );
  }

  if (err || !data) {
    return <p className="text-sm text-red-600">{err ?? "Unknown error"}</p>;
  }

  const dest = data.isContractCreation
    ? "Contract creation"
    : data.to
      ? shortAddr(data.to)
      : "—";

  return (
    <div className="space-y-3 text-sm text-zinc-200">
      <div className="grid gap-2 text-[13px]">
        <div className="flex flex-wrap gap-x-2">
          <span className="text-zinc-500">Status</span>
          <span className="font-medium text-white">{data.status}</span>
        </div>
        {data.blockNumber != null ? (
          <div className="flex flex-wrap gap-x-2">
            <span className="text-zinc-500">Block</span>
            <span className="font-mono text-zinc-200">{data.blockNumber}</span>
          </div>
        ) : null}
        <div className="flex flex-wrap gap-x-2">
          <span className="text-zinc-500">From</span>
          <span className="font-mono text-xs text-zinc-200">{data.from}</span>
        </div>
        <div className="flex flex-wrap gap-x-2">
          <span className="text-zinc-500">To</span>
          <span className="font-mono text-xs text-zinc-200">{dest}</span>
        </div>
        <div className="flex flex-wrap gap-x-2">
          <span className="text-zinc-500">Value</span>
          <span className="text-zinc-100">{data.valueLabel}</span>
        </div>
        {data.gasUsed ? (
          <div className="flex flex-wrap gap-x-2">
            <span className="text-zinc-500">Gas used</span>
            <span className="font-mono text-zinc-200">{data.gasUsed}</span>
          </div>
        ) : null}
      </div>
      {data.explorerUrl ? (
        <a
          href={data.explorerUrl}
          target="_blank"
          rel="noreferrer"
          className="inline-block text-[12px] font-semibold text-sky-400 underline hover:text-sky-300"
        >
          Open in block explorer →
        </a>
      ) : null}
    </div>
  );
}
