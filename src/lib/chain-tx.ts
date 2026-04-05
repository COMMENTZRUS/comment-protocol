import { prisma } from "@/lib/prisma";

const TX_HASH_RE = /^0x[a-fA-F0-9]{64}$/;

export function normalizeTxHash(raw: string): string {
  return raw.trim().toLowerCase();
}

export function isValidTxHash(raw: string): boolean {
  return TX_HASH_RE.test(raw.trim());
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

export async function ensureChainTransaction(
  chainId: number,
  txHash: string,
  label?: string
) {
  const hash = normalizeTxHash(txHash);
  if (!isValidTxHash(hash)) {
    throw new Error("Invalid transaction hash");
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
