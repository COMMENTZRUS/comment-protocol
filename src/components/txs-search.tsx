"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { EVM_CHAIN_OPTIONS } from "@/lib/evm-chains";
import { isValidTxHash, normalizeTxHash } from "@/lib/chain-tx";

export function TxsSearch({
  initialChainId,
  initialHash,
}: {
  initialChainId: number;
  initialHash: string;
}) {
  const router = useRouter();
  const [chainId, setChainId] = useState(initialChainId);
  const [hash, setHash] = useState(initialHash);
  const [localErr, setLocalErr] = useState<string | null>(null);

  function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setLocalErr(null);
    const h = normalizeTxHash(hash);
    if (!isValidTxHash(h)) {
      setLocalErr("Enter a 0x-prefixed 64-hex-character transaction hash.");
      return;
    }
    router.push(`/txs?chain=${chainId}&hash=${encodeURIComponent(h)}`);
  }

  return (
    <form onSubmit={onSubmit} className="space-y-3">
      <div className="flex flex-col gap-3 lg:flex-row lg:items-end">
        <div className="min-w-0 flex-1">
          <label className="block text-[11px] font-medium uppercase tracking-wide text-zinc-600">
            Chain
          </label>
          <select
            value={chainId}
            onChange={(e) => setChainId(Number(e.target.value))}
            className="mt-1 w-full border border-zinc-400 bg-white px-3 py-2 text-sm text-zinc-900 shadow-inner focus:border-zinc-800 focus:outline-none"
          >
            {EVM_CHAIN_OPTIONS.map((c) => (
              <option key={c.chainId} value={c.chainId}>
                {c.name} ({c.chainId})
              </option>
            ))}
          </select>
        </div>
        <div className="min-w-0 flex-[2]">
          <label className="block text-[11px] font-medium uppercase tracking-wide text-zinc-600">
            Transaction hash
          </label>
          <input
            type="text"
            value={hash}
            onChange={(e) => setHash(e.target.value)}
            placeholder="0x…"
            spellCheck={false}
            autoComplete="off"
            className="mt-1 w-full border border-zinc-400 bg-white px-3 py-2 font-mono text-sm text-zinc-900 shadow-inner focus:border-zinc-800 focus:outline-none"
          />
        </div>
        <button
          type="submit"
          className="border-2 border-zinc-900 bg-zinc-900 px-4 py-2 text-sm font-semibold text-white shadow-[3px_3px_0_0_rgba(0,0,0,0.15)] hover:bg-zinc-800"
        >
          Load tx
        </button>
      </div>
      {localErr ? <p className="text-[12px] text-red-700">{localErr}</p> : null}
    </form>
  );
}
