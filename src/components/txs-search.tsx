"use client";

import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";
import { TX_CHAIN_OPTIONS, txChainVm } from "@/lib/evm-chains";
import { isValidTxId, normalizeTxId } from "@/lib/chain-tx";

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

  const placeholder = useMemo(
    () =>
      txChainVm(chainId) === "solana"
        ? "Base58 transaction signature…"
        : "0x…",
    [chainId]
  );

  function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setLocalErr(null);
    if (!isValidTxId(chainId, hash)) {
      setLocalErr(
        txChainVm(chainId) === "solana"
          ? "Enter a valid Solana signature (base58, typically ~88 characters)."
          : "Enter a valid EVM hash: 0x + 64 hex characters."
      );
      return;
    }
    const id = normalizeTxId(chainId, hash);
    router.push(`/txs?chain=${chainId}&hash=${encodeURIComponent(id)}`);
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
            onChange={(e) => {
              setChainId(Number(e.target.value));
              setLocalErr(null);
            }}
            className="mt-1 w-full border border-zinc-400 bg-white px-3 py-2 text-sm text-zinc-900 shadow-inner focus:border-zinc-800 focus:outline-none"
          >
            {TX_CHAIN_OPTIONS.map((c) => (
              <option key={c.chainId} value={c.chainId}>
                {c.name} ({c.chainId}
                {c.vm === "solana" ? " · Solana" : ""})
              </option>
            ))}
          </select>
        </div>
        <div className="min-w-0 flex-[2]">
          <label className="block text-[11px] font-medium uppercase tracking-wide text-zinc-600">
            {txChainVm(chainId) === "solana"
              ? "Transaction signature"
              : "Transaction hash"}
          </label>
          <input
            type="text"
            value={hash}
            onChange={(e) => setHash(e.target.value)}
            placeholder={placeholder}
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
