import { SOLANA_MAINNET_CHAIN_ID } from "@/lib/evm-chains";
import type { FetchedTxDetail } from "@/lib/eth-json-rpc";
import { redactRpcError } from "@/lib/protocol/rpc";

type JsonRpcResponse<T> = { result?: T; error?: { message: string; code?: number } };

export function getSolanaRpcUrl(): string {
  const a = process.env.SOLANA_RPC_URL?.trim();
  if (a) return a;
  const b = process.env[`CHAIN_RPC_${SOLANA_MAINNET_CHAIN_ID}`]?.trim();
  if (b) return b;
  return "https://api.mainnet-beta.solana.com";
}

export async function jsonRpcPost<T>(
  url: string,
  method: string,
  params: unknown[],
  timeoutMs = 8_000,
): Promise<T> {
  const safeTimeoutMs =
    typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? Math.trunc(timeoutMs)
      : 8_000;
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      cache: "no-store",
      signal: AbortSignal.timeout(safeTimeoutMs),
    });
  } catch (err) {
    throw new Error(redactRpcError(err));
  }
  if (!res.ok) {
    throw new Error(`RPC HTTP ${res.status}`);
  }
  let j: JsonRpcResponse<T>;
  try {
    j = (await res.json()) as JsonRpcResponse<T>;
  } catch (err) {
    throw new Error(redactRpcError(err));
  }
  if (j.error) {
    throw new Error(redactRpcError(j.error.message ?? "RPC error"));
  }
  return j.result as T;
}

export async function solanaRpc<T>(
  method: string,
  params: unknown[],
  timeoutMs = 8_000,
): Promise<T> {
  return jsonRpcPost<T>(getSolanaRpcUrl(), method, params, timeoutMs);
}

function accountKeyAt(
  keys: unknown,
  index: number
): string | null {
  if (!Array.isArray(keys) || index < 0 || index >= keys.length) return null;
  const k = keys[index];
  if (typeof k === "string") return k;
  if (k && typeof k === "object" && "pubkey" in k) {
    const p = (k as { pubkey?: unknown }).pubkey;
    return typeof p === "string" ? p : null;
  }
  return null;
}

function feePayerFromMessage(message: unknown): string {
  if (!message || typeof message !== "object") return "";
  const m = message as { accountKeys?: unknown };
  return accountKeyAt(m.accountKeys, 0) ?? "";
}

function firstProgramId(message: unknown): string | null {
  if (!message || typeof message !== "object") return null;
  const m = message as {
    accountKeys?: unknown;
    instructions?: { programIdIndex?: number }[];
  };
  const ix = m.instructions?.[0];
  if (!ix || typeof ix.programIdIndex !== "number") return null;
  return accountKeyAt(m.accountKeys, ix.programIdIndex);
}

export async function fetchSolanaTransactionDetail(
  chainId: number,
  signature: string
): Promise<FetchedTxDetail | null> {
  const result = await solanaRpc<unknown | null>("getTransaction", [
    signature,
    {
      encoding: "json",
      maxSupportedTransactionVersion: 0,
    },
  ]);

  if (result == null) return null;

  const row = result as {
    slot?: number;
    meta?: { err?: unknown; fee?: number; computeUnitsConsumed?: number } | null;
    transaction?: { message?: unknown; signatures?: string[] };
  };

  const slot = typeof row.slot === "number" ? row.slot : null;
  const meta = row.meta;
  const msg = row.transaction?.message;

  let status: FetchedTxDetail["status"] = "unknown";
  if (meta) {
    status = meta.err == null ? "success" : "failed";
  }

  const feeLamports = meta?.fee ?? 0;
  const feeSol = feeLamports / 1e9;
  const feeStr =
    feeSol >= 1e-6
      ? `${feeSol < 0.000001 ? feeSol.toExponential(2) : feeSol.toFixed(6)} SOL fee`
      : `${feeLamports} lamports fee`;

  const from = feePayerFromMessage(msg);
  const program = firstProgramId(msg);
  const to = program ?? null;

  const cu = meta?.computeUnitsConsumed;

  return {
    chainId,
    hash: signature,
    from,
    to,
    valueWeiHex: "0x0",
    valueLabel: feeStr,
    blockNumber: slot,
    status,
    gasUsed: cu != null ? String(cu) : null,
    isContractCreation: false,
  };
}
