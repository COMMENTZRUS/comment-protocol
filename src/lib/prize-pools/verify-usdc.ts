import { PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { getSolanaRpcUrl } from "@/lib/solana-json-rpc";
import { getEvmRpcUrl } from "@/lib/evm-chains";
import {
  ETH_PRIZE_CHAIN_ID,
  ETH_USDC_ADDRESS,
  getEthMinConfirmations,
  isValidSolanaSignature,
  MAX_DEPOSIT_TX_AGE_SEC,
  normalizeEthTxHash,
  SOLANA_USDC_MINT,
} from "./config";

const ERC20_TRANSFER_TOPIC =
  "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

const MAX_FUTURE_SKEW_SEC = 300;
const MEMO_PROGRAM_IDS = new Set([
  "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr",
  "Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo",
]);

type JsonRpcResponse<T> = { result?: T; error?: { message?: string } };

type TokenBalanceEntry = {
  accountIndex: number;
  mint: string;
  owner?: string;
  uiTokenAmount?: { amount?: string };
};

type ParsedSolanaInstruction = {
  program?: string;
  programId?: string;
  parsed?: unknown;
};

type SolanaTxResult = {
  blockTime?: number | null;
  meta?: {
    err?: unknown;
    preTokenBalances?: TokenBalanceEntry[];
    postTokenBalances?: TokenBalanceEntry[];
    loadedAddresses?: {
      writable?: string[];
      readonly?: string[];
    };
  } | null;
  transaction?: {
    message?: {
      accountKeys?: Array<string | { pubkey?: string }>;
      instructions?: ParsedSolanaInstruction[];
    };
  };
};

export type VerifiedDeposit =
  | {
      ok: true;
      amountMicroUsdc: bigint;
      donorAddress: string;
      normalizedTxHash: string;
    }
  | {
      ok: false;
      error: string;
    };

async function jsonRpc<T>(url: string, method: string, params: unknown[]): Promise<T> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    cache: "no-store",
    signal: AbortSignal.timeout(12_000),
  });
  if (!res.ok) throw new Error(`RPC HTTP ${res.status}`);
  const body = (await res.json()) as JsonRpcResponse<T>;
  if (body.error) throw new Error(body.error.message ?? "RPC error");
  return body.result as T;
}

function resolveAllSolanaAccountKeys(tx: SolanaTxResult): string[] {
  const staticKeys = (tx.transaction?.message?.accountKeys ?? []).map((entry) =>
    typeof entry === "string" ? entry : (entry?.pubkey ?? "")
  );
  const loadedWritable = tx.meta?.loadedAddresses?.writable ?? [];
  const loadedReadonly = tx.meta?.loadedAddresses?.readonly ?? [];
  return [...staticKeys, ...loadedWritable, ...loadedReadonly];
}

function extractSolanaMemos(tx: SolanaTxResult): string[] {
  const memos: string[] = [];
  for (const ix of tx.transaction?.message?.instructions ?? []) {
    const isMemo =
      ix.program === "spl-memo" ||
      (typeof ix.programId === "string" && MEMO_PROGRAM_IDS.has(ix.programId));
    if (isMemo && typeof ix.parsed === "string") {
      memos.push(ix.parsed.trim());
    }
  }
  return memos;
}

/**
 * Verifies a finalized SPL USDC deposit on Solana:
 * - Requires commitment: "finalized" and meta.err === null
 * - Enforces max tx age (<= 30 min) using tx.blockTime (rejects missing blockTime)
 * - Merges meta.loadedAddresses (writable + readonly) into accountKeys for v0 ALTs
 * - Derives canonical expected recipient ATA and accepts credits ONLY to that exact canonical ATA
 * - Computes net balance delta (inflows minus outflows) so internal rebalances yield 0
 */
export async function verifySolanaUsdcDeposit(params: {
  txSignature: string;
  expectedRecipientOwner: string;
  expectedRecipientAta?: string | null;
  usdcMint?: string;
  expectedPoolMemo?: string;
  maxAgeSeconds?: number;
}): Promise<VerifiedDeposit> {
  const sig = params.txSignature.trim();
  if (!isValidSolanaSignature(sig)) {
    return { ok: false, error: "Invalid Solana transaction signature format." };
  }

  const mint = params.usdcMint ?? SOLANA_USDC_MINT;
  let canonicalAta: string;
  try {
    canonicalAta = getAssociatedTokenAddressSync(
      new PublicKey(mint),
      new PublicKey(params.expectedRecipientOwner),
      true
    ).toBase58();
  } catch {
    return { ok: false, error: "Invalid Solana recipient configuration." };
  }

  // If caller passed expectedRecipientAta, ensure it matches the canonical ATA
  if (
    params.expectedRecipientAta &&
    params.expectedRecipientAta.trim() !== canonicalAta
  ) {
    return { ok: false, error: "Solana recipient token account mismatch." };
  }

  let tx: SolanaTxResult | null;
  try {
    tx = await jsonRpc<SolanaTxResult | null>(getSolanaRpcUrl(), "getTransaction", [
      sig,
      {
        encoding: "jsonParsed",
        commitment: "finalized",
        maxSupportedTransactionVersion: 0,
      },
    ]);
  } catch {
    return {
      ok: false,
      error: "Solana RPC lookup failed. Please retry in a moment.",
    };
  }

  if (!tx) {
    return {
      ok: false,
      error:
        "Solana transaction is not finalized yet. Wait a few seconds for finalization and retry.",
    };
  }
  if (tx.meta?.err != null) {
    return { ok: false, error: "Solana transaction failed on-chain." };
  }

  // Enforce strict transaction recency using blockTime (reject missing/stale/future timestamps)
  if (
    typeof tx.blockTime !== "number" ||
    !Number.isFinite(tx.blockTime) ||
    tx.blockTime <= 0
  ) {
    return {
      ok: false,
      error: "Solana transaction timestamp is unavailable; cannot verify deposit recency.",
    };
  }
  const nowSec = Math.floor(Date.now() / 1000);
  const maxAge = params.maxAgeSeconds ?? MAX_DEPOSIT_TX_AGE_SEC;
  const ageSec = nowSec - tx.blockTime;
  if (ageSec > maxAge) {
    return {
      ok: false,
      error: "This Solana transaction is too old to be credited as a new deposit.",
    };
  }
  if (ageSec < -MAX_FUTURE_SKEW_SEC) {
    return {
      ok: false,
      error: "Solana transaction timestamp is invalid.",
    };
  }

  // If a pool-binding memo is present in the transaction, verify it matches this pool
  if (params.expectedPoolMemo) {
    const memos = extractSolanaMemos(tx);
    const poolMemos = memos.filter((m) => m.startsWith("comment-protocol:pool:"));
    if (poolMemos.length > 0 && !poolMemos.includes(params.expectedPoolMemo)) {
      return {
        ok: false,
        error: "Transaction memo is bound to a different prize pool.",
      };
    }
  }

  const allKeys = resolveAllSolanaAccountKeys(tx);

  const preByIdx = new Map<number, { amount: bigint; owner?: string }>();
  for (const b of tx.meta?.preTokenBalances ?? []) {
    if (b.mint === mint && b.uiTokenAmount?.amount && /^\d+$/.test(b.uiTokenAmount.amount)) {
      preByIdx.set(b.accountIndex, {
        amount: BigInt(b.uiTokenAmount.amount),
        owner: b.owner,
      });
    }
  }

  const postByIdx = new Map<number, { amount: bigint; owner?: string }>();
  for (const b of tx.meta?.postTokenBalances ?? []) {
    if (b.mint === mint && b.uiTokenAmount?.amount && /^\d+$/.test(b.uiTokenAmount.amount)) {
      postByIdx.set(b.accountIndex, {
        amount: BigInt(b.uiTokenAmount.amount),
        owner: b.owner,
      });
    }
  }

  const allIndices = new Set<number>([...preByIdx.keys(), ...postByIdx.keys()]);

  let canonicalAtaNetDelta = BigInt(0);
  let recipientOwnerNetDelta = BigInt(0);
  let donorAddress = allKeys[0] ?? "";
  let biggestOutflow = BigInt(0);

  for (const idx of allIndices) {
    const preEntry = preByIdx.get(idx);
    const postEntry = postByIdx.get(idx);
    const preAmt = preEntry?.amount ?? BigInt(0);
    const postAmt = postEntry?.amount ?? BigInt(0);
    const delta = postAmt - preAmt;
    if (delta === BigInt(0)) continue;

    const owner = postEntry?.owner ?? preEntry?.owner;
    const acctPubkey = idx >= 0 && idx < allKeys.length ? allKeys[idx] : "";
    const isCanonicalAta = acctPubkey === canonicalAta;
    const isRecipientOwner = owner === params.expectedRecipientOwner;

    if (isCanonicalAta) {
      // If owner metadata is present, require it to match expectedRecipientOwner
      if (owner && owner !== params.expectedRecipientOwner) {
        continue;
      }
      canonicalAtaNetDelta += delta;
    }

    if (isCanonicalAta || isRecipientOwner) {
      recipientOwnerNetDelta += delta;
    } else if (delta < BigInt(0) && -delta > biggestOutflow) {
      biggestOutflow = -delta;
      if (owner) donorAddress = owner;
    }
  }

  // Net deposit must credit the canonical ATA AND be a net inflow for the recipient owner overall
  const effectiveNetDelta =
    canonicalAtaNetDelta < recipientOwnerNetDelta
      ? canonicalAtaNetDelta
      : recipientOwnerNetDelta;

  if (effectiveNetDelta <= BigInt(0)) {
    return {
      ok: false,
      error: "No net incoming finalized Solana USDC transfer to this pool's deposit account was found.",
    };
  }

  return {
    ok: true,
    amountMicroUsdc: effectiveNetDelta,
    donorAddress: donorAddress || params.expectedRecipientOwner,
    normalizedTxHash: sig,
  };
}

type EthReceiptLog = {
  address?: string;
  topics?: string[];
  data?: string;
};

type EthReceipt = {
  status?: string;
  from?: string;
  blockNumber?: string;
  logs?: EthReceiptLog[];
};

type EthBlock = {
  number?: string;
  timestamp?: string;
};

function decodeTopicAddress(topic: string | undefined): string | null {
  if (!topic || !/^0x[0-9a-fA-F]{64}$/.test(topic)) return null;
  // Upper 12 bytes (24 hex chars after 0x) must be zero-padded for canonical ABI address encoding
  if (!/^0x0{24}[0-9a-fA-F]{40}$/.test(topic)) return null;
  return `0x${topic.slice(26).toLowerCase()}`;
}

function parseHexQuantity(raw: string | undefined): bigint | null {
  if (!raw || !/^0x[0-9a-fA-F]+$/.test(raw)) return null;
  try {
    return BigInt(raw);
  } catch {
    return null;
  }
}

/**
 * Verifies an ERC-20 USDC Transfer log on Ethereum (or configured EVM chain):
 * - Canonicalizes txHash to strict lowercase ^0x[0-9a-f]{64}$
 * - Verifies receipt.status === "0x1"
 * - Checks block confirmation depth (>= ETH_PRIZE_MIN_CONFIRMATIONS, default 6)
 * - Checks block timestamp recency (<= 30 minutes)
 * - Enforces exact 32-byte Transfer log data (66 chars) and exact 3 topics
 * - Computes net delta (inflows minus outflows) for expectedRecipientAddress
 */
export async function verifyEthUsdcDeposit(params: {
  txHash: string;
  expectedRecipientAddress: string;
  usdcContract?: string;
  chainId?: number;
  minConfirmations?: number;
  maxAgeSeconds?: number;
}): Promise<VerifiedDeposit> {
  const hash = normalizeEthTxHash(params.txHash);
  if (!hash) {
    return { ok: false, error: "Invalid Ethereum transaction hash format." };
  }

  const chainId = params.chainId ?? ETH_PRIZE_CHAIN_ID;
  const rpcUrl = getEvmRpcUrl(chainId);
  const usdcContract = (params.usdcContract ?? ETH_USDC_ADDRESS).toLowerCase();
  const recipient = params.expectedRecipientAddress.trim().toLowerCase();
  const minConfirmations = params.minConfirmations ?? getEthMinConfirmations();

  let receipt: EthReceipt | null;
  try {
    receipt = await jsonRpc<EthReceipt | null>(
      rpcUrl,
      "eth_getTransactionReceipt",
      [hash]
    );
  } catch {
    return {
      ok: false,
      error: "Ethereum RPC lookup failed. Please retry in a moment.",
    };
  }

  if (!receipt) {
    return {
      ok: false,
      error: "Ethereum transaction receipt not found yet. Wait for confirmation and retry.",
    };
  }
  if (receipt.status !== "0x1") {
    return { ok: false, error: "Ethereum transaction reverted on-chain." };
  }

  const txBlockNum = parseHexQuantity(receipt.blockNumber);
  if (txBlockNum === null || txBlockNum <= BigInt(0)) {
    return {
      ok: false,
      error: "Ethereum transaction is not included in a confirmed block yet.",
    };
  }

  let latestBlockHex: string | null;
  let txBlock: EthBlock | null;
  try {
    [latestBlockHex, txBlock] = await Promise.all([
      jsonRpc<string | null>(rpcUrl, "eth_blockNumber", []),
      jsonRpc<EthBlock | null>(rpcUrl, "eth_getBlockByNumber", [
        receipt.blockNumber,
        false,
      ]),
    ]);
  } catch {
    return {
      ok: false,
      error: "Ethereum block verification failed. Please retry in a moment.",
    };
  }

  const latestBlockNum = parseHexQuantity(latestBlockHex ?? undefined);
  if (latestBlockNum === null || latestBlockNum < txBlockNum) {
    return {
      ok: false,
      error: "Could not confirm Ethereum block depth. Please retry shortly.",
    };
  }

  const confirmations = latestBlockNum - txBlockNum + BigInt(1);
  if (confirmations < BigInt(minConfirmations)) {
    return {
      ok: false,
      error: `Ethereum transaction has ${confirmations.toString()} of ${minConfirmations} required confirmations. Please wait a minute and retry.`,
    };
  }

  const blockTimestampBig = parseHexQuantity(txBlock?.timestamp);
  if (blockTimestampBig === null || blockTimestampBig <= BigInt(0)) {
    return {
      ok: false,
      error: "Ethereum block timestamp is unavailable; cannot verify deposit recency.",
    };
  }
  const blockTimestampSec = Number(blockTimestampBig);
  const nowSec = Math.floor(Date.now() / 1000);
  const maxAge = params.maxAgeSeconds ?? MAX_DEPOSIT_TX_AGE_SEC;
  const ageSec = nowSec - blockTimestampSec;
  if (ageSec > maxAge) {
    return {
      ok: false,
      error: "This Ethereum transaction is too old to be credited as a new deposit.",
    };
  }
  if (ageSec < -MAX_FUTURE_SKEW_SEC) {
    return {
      ok: false,
      error: "Ethereum block timestamp is invalid.",
    };
  }

  let netDelta = BigInt(0);
  let largestInflow = BigInt(0);
  let donor = receipt.from?.toLowerCase() ?? "";

  for (const log of receipt.logs ?? []) {
    if (log.address?.toLowerCase() !== usdcContract) continue;
    const topics = log.topics ?? [];
    if (topics.length !== 3) continue;
    if (topics[0]?.toLowerCase() !== ERC20_TRANSFER_TOPIC) continue;

    // Require exact 32-byte ABI-encoded uint256 value (0x + 64 hex chars = 66 chars)
    if (!log.data || !/^0x[0-9a-fA-F]{64}$/.test(log.data)) continue;

    const fromAddr = decodeTopicAddress(topics[1]);
    const toAddr = decodeTopicAddress(topics[2]);
    if (!fromAddr || !toAddr) continue;

    const amount = BigInt(log.data);
    if (amount <= BigInt(0)) continue;

    if (toAddr === recipient && fromAddr !== recipient) {
      netDelta += amount;
      if (amount > largestInflow) {
        largestInflow = amount;
        donor = fromAddr;
      }
    } else if (fromAddr === recipient && toAddr !== recipient) {
      netDelta -= amount;
    }
  }

  if (netDelta <= BigInt(0)) {
    return {
      ok: false,
      error: "No net incoming Ethereum USDC transfer to this pool's deposit address was found.",
    };
  }

  return {
    ok: true,
    amountMicroUsdc: netDelta,
    donorAddress: donor,
    normalizedTxHash: hash,
  };
}
