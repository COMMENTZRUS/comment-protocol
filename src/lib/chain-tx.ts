import { prisma } from "@/lib/prisma";
import { txChainVm } from "@/lib/evm-chains";
import type { FetchedTxDetail } from "@/lib/eth-json-rpc";

const EVM_TX_HASH_RE = /^0x[a-fA-F0-9]{64}$/;
/** Base58 (Solana tx signatures are ~88 chars; allow a small range). */
const SOLANA_SIG_RE = /^[1-9A-HJ-NP-Za-km-z]{86,90}$/;

export function normalizeTxHash(raw: string): string {
  return raw.trim().toLowerCase();
}

export function isValidTxHash(raw: string): boolean {
  return EVM_TX_HASH_RE.test(raw.trim());
}

export function isValidSolanaSignature(raw: string): boolean {
  return SOLANA_SIG_RE.test(raw.trim());
}

export function normalizeTxId(chainId: number, raw: string): string {
  const t = raw.trim();
  if (txChainVm(chainId) === "solana") return t;
  return t.toLowerCase();
}

export function isValidTxId(chainId: number, raw: string): boolean {
  const t = raw.trim();
  const vm = txChainVm(chainId);
  if (vm === "solana") return isValidSolanaSignature(t);
  if (vm === "evm") return EVM_TX_HASH_RE.test(t);
  return false;
}

function shortAddr(a: string): string {
  if (!a || a.length < 12) return a;
  return `${a.slice(0, 6)}…${a.slice(-4)}`;
}

export function defaultTxLabel(detail: {
  from: string;
  to: string | null;
  valueLabel: string;
  isContractCreation: boolean;
}): string {
  const dest = detail.isContractCreation
    ? "contract create"
    : detail.to
      ? shortAddr(detail.to)
      : "—";
  return `${shortAddr(detail.from)} → ${dest} · ${detail.valueLabel}`;
}

export function defaultSolanaTxLabel(detail: FetchedTxDetail): string {
  const slot =
    detail.blockNumber != null ? `slot ${detail.blockNumber}` : "Solana";
  return `${shortAddr(detail.from || "—")} · ${slot} · ${detail.valueLabel}`;
}

export async function ensureChainTransaction(
  chainId: number,
  txHashRaw: string,
  label?: string
) {
  const hash = normalizeTxId(chainId, txHashRaw);
  if (!isValidTxId(chainId, txHashRaw)) {
    throw new Error("Invalid transaction id");
  }
  const lbl = (label ?? "").trim() || hash;

  return prisma.chainTransaction.upsert({
    where: {
      chainId_txHash: { chainId, txHash: hash },
    },
    create: {
      chainId,
      txHash: hash,
      label: lbl,
    },
    update: {
      ...(label && label.trim() ? { label: label.trim() } : {}),
    },
  });
}
