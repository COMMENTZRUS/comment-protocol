import { ComputeBudgetProgram, PublicKey, Transaction } from "@solana/web3.js";
import { getSolanaRpcUrl } from "@/lib/solana-json-rpc";

/** Hard safety cap on dynamic priority fees (250k microLamports / CU — well below client 5M cap). */
export const MAX_PRIORITY_FEE_MICRO_LAMPORTS = 250_000;
/** Default compute unit budget (strictly <= 400k CU client validator cap). */
export const DEFAULT_COMPUTE_UNIT_LIMIT = 200_000;
/** Default upper bound for user-signed client-validated transactions. */
export const MAX_COMPUTE_UNIT_LIMIT = 400_000;
/** Absolute Solana transaction CU ceiling for server-signed multi-instruction batches (H-V4-06). */
export const MAX_SERVER_COMPUTE_UNIT_LIMIT = 1_400_000;

function resolveFeeHardCap(rawMax?: number): number {
  if (typeof rawMax !== "number" || !Number.isFinite(rawMax)) {
    return MAX_PRIORITY_FEE_MICRO_LAMPORTS;
  }
  return Math.max(
    0,
    Math.min(MAX_PRIORITY_FEE_MICRO_LAMPORTS, Math.trunc(rawMax)),
  );
}

function resolveComputeUnitLimit(
  rawLimit?: number,
  rawMaxLimit?: number,
): number {
  const upperBound =
    typeof rawMaxLimit === "number" && Number.isFinite(rawMaxLimit)
      ? Math.max(
          1_000,
          Math.min(MAX_SERVER_COMPUTE_UNIT_LIMIT, Math.trunc(rawMaxLimit)),
        )
      : MAX_COMPUTE_UNIT_LIMIT;
  const requested =
    typeof rawLimit === "number" && Number.isFinite(rawLimit)
      ? Math.trunc(rawLimit)
      : DEFAULT_COMPUTE_UNIT_LIMIT;
  return Math.max(1_000, Math.min(upperBound, requested));
}

function resolveTimeoutMs(rawTimeout?: number, fallback = 4_000): number {
  if (typeof rawTimeout !== "number" || !Number.isFinite(rawTimeout) || rawTimeout <= 0) {
    return fallback;
  }
  return Math.min(30_000, Math.max(250, Math.trunc(rawTimeout)));
}

export type HeliusPriorityLevel =
  | "Min"
  | "Low"
  | "Medium"
  | "High"
  | "VeryHigh"
  | "UnsafeMax"
  | "Default";

type PriorityFeeRpcResponse = {
  result?: {
    priorityFeeEstimate?: number;
  };
  error?: {
    code?: number;
    message?: string;
  };
};

/**
 * Extracts unique Base58 writable account keys from a legacy Solana `Transaction`
 * (including `feePayer`) for Helius `getPriorityFeeEstimate` account-level lock estimation.
 * Falls back to all referenced instruction keys if none are flagged writable (e.g. SPL Memo).
 */
export function extractWritableAccountKeys(
  tx: Transaction,
  feePayer?: PublicKey | null,
): string[] {
  const writable = new Set<string>();
  const allKeys = new Set<string>();
  const payer = feePayer ?? tx.feePayer ?? null;
  if (payer) {
    writable.add(payer.toBase58());
    allKeys.add(payer.toBase58());
  }
  for (const ix of tx.instructions) {
    for (const meta of ix.keys) {
      const keyStr = meta.pubkey.toBase58();
      allKeys.add(keyStr);
      if (meta.isWritable) {
        writable.add(keyStr);
      }
    }
  }
  return Array.from(writable.size > 0 ? writable : allKeys);
}

/**
 * Calls Helius JSON-RPC `getPriorityFeeEstimate` for the provided `accountKeys`,
 * enforcing a hard safety cap (`MAX_PRIORITY_FEE_MICRO_LAMPORTS`).
 *
 * Returns `null` silently on non-Helius RPCs (method not found / unsupported / timeout)
 * so callers fall back cleanly without breaking standard or devnet RPCs.
 */
export async function getPriorityFeeEstimate(params: {
  rpcUrl?: string;
  accountKeys: string[];
  priorityLevel?: HeliusPriorityLevel;
  maxMicroLamports?: number;
  timeoutMs?: number;
}): Promise<number | null> {
  const rpcUrl = (params.rpcUrl || getSolanaRpcUrl()).trim();
  if (!rpcUrl) return null;

  const accountKeys = Array.from(
    new Set(params.accountKeys.map((k) => k.trim()).filter(Boolean)),
  ).slice(0, 64);
  if (accountKeys.length === 0) return null;

  const hardCap = resolveFeeHardCap(params.maxMicroLamports);

  try {
    const res = await fetch(rpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "getPriorityFeeEstimate",
        params: [
          {
            accountKeys,
            options: {
              priorityLevel: params.priorityLevel ?? "Medium",
              recommended: true,
            },
          },
        ],
      }),
      cache: "no-store",
      signal: AbortSignal.timeout(resolveTimeoutMs(params.timeoutMs, 4_000)),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as PriorityFeeRpcResponse;
    if (body.error) return null;
    const rawEstimate = body.result?.priorityFeeEstimate;
    if (typeof rawEstimate !== "number" || !Number.isFinite(rawEstimate) || rawEstimate < 0) {
      return null;
    }
    return Math.min(Math.ceil(rawEstimate), hardCap);
  } catch {
    return null;
  }
}

export type PrependPriorityFeeResult = {
  applied: boolean;
  microLamports: number | null;
  computeUnitLimit: number | null;
};

/**
 * Prepends `ComputeBudgetProgram.setComputeUnitLimit` + `ComputeBudgetProgram.setComputeUnitPrice`
 * to a Solana `Transaction` when Helius `getPriorityFeeEstimate` returns a positive estimate
 * (or when a positive `fallbackMicroLamports` is supplied).
 *
 * Safe & idempotent:
 * - No-ops if the transaction already has any ComputeBudget instruction (never exceeds <=2 ixs).
 * - No-ops when the chosen priority fee is `0` (avoids 2-ix overhead for zero priority fee).
 * - Clamps CU limit <= `maxComputeUnitLimit` (default 400k for client-signed txs, up to 1.4M for
 *   server-signed multi-ix txs) and priority fee <= MAX_PRIORITY_FEE_MICRO_LAMPORTS (250,000).
 * - Silently no-ops on non-Helius RPCs that don't support `getPriorityFeeEstimate`.
 */
export async function prependPriorityFeeInstructions(
  tx: Transaction,
  opts?: {
    rpcUrl?: string;
    feePayer?: PublicKey | null;
    computeUnitLimit?: number;
    /** Optional CU ceiling override (defaults to 400k; capped at 1.4M for server-signed txs). */
    maxComputeUnitLimit?: number;
    priorityLevel?: HeliusPriorityLevel;
    maxMicroLamports?: number;
    fallbackMicroLamports?: number | null;
    timeoutMs?: number;
  },
): Promise<PrependPriorityFeeResult> {
  const alreadyHasComputeBudget = tx.instructions.some((ix) =>
    ix.programId.equals(ComputeBudgetProgram.programId),
  );
  if (alreadyHasComputeBudget) {
    return { applied: false, microLamports: null, computeUnitLimit: null };
  }

  const accountKeys = extractWritableAccountKeys(tx, opts?.feePayer);
  const estimate = await getPriorityFeeEstimate({
    rpcUrl: opts?.rpcUrl,
    accountKeys,
    priorityLevel: opts?.priorityLevel ?? "Medium",
    maxMicroLamports: opts?.maxMicroLamports,
    timeoutMs: opts?.timeoutMs,
  });

  const hardCap = resolveFeeHardCap(opts?.maxMicroLamports);

  const chosenFee =
    estimate !== null
      ? estimate
      : typeof opts?.fallbackMicroLamports === "number" &&
          Number.isFinite(opts.fallbackMicroLamports) &&
          opts.fallbackMicroLamports >= 0
        ? Math.min(Math.ceil(opts.fallbackMicroLamports), hardCap)
        : null;

  if (chosenFee === null || chosenFee <= 0) {
    return { applied: false, microLamports: null, computeUnitLimit: null };
  }

  const units = resolveComputeUnitLimit(
    opts?.computeUnitLimit,
    opts?.maxComputeUnitLimit,
  );

  const limitIx = ComputeBudgetProgram.setComputeUnitLimit({ units });
  const priceIx = ComputeBudgetProgram.setComputeUnitPrice({
    microLamports: chosenFee,
  });
  tx.instructions.unshift(limitIx, priceIx);

  return {
    applied: true,
    microLamports: chosenFee,
    computeUnitLimit: units,
  };
}
