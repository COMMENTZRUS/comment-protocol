import { PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { jsonRpcPost, solanaRpc } from "@/lib/solana-json-rpc";
import { getEvmRpcUrl } from "@/lib/evm-chains";
import { isValidSolanaSignature } from "@/lib/protocol/tips";
import {
  ETH_PRIZE_CHAIN_ID,
  ETH_USDC_ADDRESS,
  SOLANA_USDC_MINT,
} from "./config";

const ERC20_TRANSFER_TOPIC =
  "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

const MAX_DEPOSIT_AGE_SECONDS = 24 * 60 * 60; // 24 hours
const MAX_FUTURE_SKEW_SECONDS = 300; // 5 minutes
const MIN_ETH_CONFIRMATIONS = BigInt(12);
const HEX_NUM_RE = /^0x[0-9a-fA-F]+$/;

type TokenBalanceEntry = {
  accountIndex: number;
  mint: string;
  owner?: string;
  uiTokenAmount?: { amount?: string };
};

type SolanaTxResult = {
  blockTime?: number | null;
  meta?: {
    err?: unknown;
    preTokenBalances?: TokenBalanceEntry[];
    postTokenBalances?: TokenBalanceEntry[];
  } | null;
  transaction?: {
    message?: {
      accountKeys?: Array<string | { pubkey?: string }>;
    };
  };
};

export type VerifiedDeposit =
  | {
      ok: true;
      amountMicroUsdc: bigint;
      donorAddress: string;
    }
  | {
      ok: false;
      error: string;
    };

function getAccountKey(keys: Array<string | { pubkey?: string }> | undefined, idx: number): string | null {
  if (!keys || idx < 0 || idx >= keys.length) return null;
  const entry = keys[idx];
  if (typeof entry === "string") return entry;
  return typeof entry?.pubkey === "string" ? entry.pubkey : null;
}

/**
 * Verifies an SPL USDC deposit on Solana by checking confirmed token balance deltas
 * for the pool's reserve owner (or reserve ATA).
 */
export async function verifySolanaUsdcDeposit(params: {
  txSignature: string;
  expectedRecipientOwner: string;
  expectedRecipientAta?: string | null;
  usdcMint?: string;
}): Promise<VerifiedDeposit> {
  const sig = params.txSignature.trim();
  if (!isValidSolanaSignature(sig)) {
    return { ok: false, error: "Invalid Solana transaction signature format." };
  }

  const mint = params.usdcMint ?? SOLANA_USDC_MINT;
  let expectedAta = params.expectedRecipientAta?.trim() || null;
  if (!expectedAta) {
    try {
      expectedAta = getAssociatedTokenAddressSync(
        new PublicKey(mint),
        new PublicKey(params.expectedRecipientOwner),
        true
      ).toBase58();
    } catch {
      return { ok: false, error: "Invalid Solana recipient configuration." };
    }
  }

  let tx: SolanaTxResult | null;
  try {
    tx = await solanaRpc<SolanaTxResult | null>(
      "getTransaction",
      [
        sig,
        {
          encoding: "jsonParsed",
          commitment: "finalized",
          maxSupportedTransactionVersion: 0,
        },
      ],
      12_000,
    );
  } catch (err) {
    return {
      ok: false,
      error: `Solana RPC lookup failed: ${err instanceof Error ? err.message : "unknown error"}`,
    };
  }

  if (!tx) {
    return { ok: false, error: "Solana transaction is not finalized yet. Wait a few seconds and retry." };
  }
  if (tx.meta?.err != null) {
    return { ok: false, error: "Solana transaction failed on-chain." };
  }
  if (typeof tx.blockTime !== "number" || !Number.isFinite(tx.blockTime)) {
    return { ok: false, error: "Solana transaction is missing a finalized block timestamp." };
  }
  const nowSec = Math.floor(Date.now() / 1000);
  if (
    nowSec - tx.blockTime > MAX_DEPOSIT_AGE_SECONDS ||
    tx.blockTime > nowSec + MAX_FUTURE_SKEW_SECONDS
  ) {
    return {
      ok: false,
      error: "Solana deposit transaction must be finalized within the last 24 hours.",
    };
  }

  const keys = tx.transaction?.message?.accountKeys;
  const preMap = new Map<number, bigint>();
  for (const b of tx.meta?.preTokenBalances ?? []) {
    if (b.mint === mint && b.uiTokenAmount?.amount) {
      preMap.set(b.accountIndex, BigInt(b.uiTokenAmount.amount));
    }
  }

  let receivedDelta = BigInt(0);
  let donorAddress = getAccountKey(keys, 0) ?? "";
  let biggestOutflow = BigInt(0);

  for (const post of tx.meta?.postTokenBalances ?? []) {
    if (post.mint !== mint || !post.uiTokenAmount?.amount) continue;
    const preAmt = preMap.get(post.accountIndex) ?? BigInt(0);
    const postAmt = BigInt(post.uiTokenAmount.amount);
    const delta = postAmt - preAmt;
    const acctPubkey = getAccountKey(keys, post.accountIndex);

    const isRecipient =
      post.owner === params.expectedRecipientOwner ||
      (expectedAta != null && acctPubkey === expectedAta);

    if (isRecipient && delta > BigInt(0)) {
      receivedDelta += delta;
    } else if (delta < BigInt(0) && -delta > biggestOutflow) {
      biggestOutflow = -delta;
      if (post.owner) donorAddress = post.owner;
    }
  }

  if (receivedDelta <= BigInt(0)) {
    return {
      ok: false,
      error: `No incoming Solana USDC transfer to ${params.expectedRecipientOwner} was found in this transaction.`,
    };
  }

  return {
    ok: true,
    amountMicroUsdc: receivedDelta,
    donorAddress: donorAddress || params.expectedRecipientOwner,
  };
}

type EthReceiptLog = {
  address?: string;
  topics?: string[];
  data?: string;
  removed?: boolean;
};

type EthReceipt = {
  status?: string;
  removed?: boolean;
  blockNumber?: string;
  from?: string;
  logs?: EthReceiptLog[];
};

function decodeTopicAddress(topic: string | undefined): string | null {
  if (!topic || !/^0x[0-9a-fA-F]{64}$/.test(topic)) return null;
  return `0x${topic.slice(26).toLowerCase()}`;
}

/**
 * Verifies an ERC-20 USDC Transfer log on Ethereum (or configured EVM chain)
 * directly against `eth_getTransactionReceipt`, enforcing `eth_chainId`,
 * `receipt.removed !== true`, `>= 12` confirmations, and `<= 24h` freshness.
 */
export async function verifyEthUsdcDeposit(params: {
  txHash: string;
  expectedRecipientAddress: string;
  usdcContract?: string;
  chainId?: number;
}): Promise<VerifiedDeposit> {
  const hash = params.txHash.trim();
  if (!/^0x[0-9a-fA-F]{64}$/.test(hash)) {
    return { ok: false, error: "Invalid Ethereum transaction hash format." };
  }

  const chainId = params.chainId ?? ETH_PRIZE_CHAIN_ID;
  const usdcContract = (params.usdcContract ?? ETH_USDC_ADDRESS).toLowerCase();
  const recipient = params.expectedRecipientAddress.toLowerCase();
  const rpcUrl = getEvmRpcUrl(chainId);

  let rpcChainIdHex: string | null;
  let receipt: EthReceipt | null;
  try {
    [rpcChainIdHex, receipt] = await Promise.all([
      jsonRpcPost<string | null>(rpcUrl, "eth_chainId", [], 12_000),
      jsonRpcPost<EthReceipt | null>(
        rpcUrl,
        "eth_getTransactionReceipt",
        [hash],
        12_000,
      ),
    ]);
  } catch (err) {
    return {
      ok: false,
      error: `Ethereum RPC lookup failed: ${err instanceof Error ? err.message : "unknown error"}`,
    };
  }

  if (!rpcChainIdHex || !HEX_NUM_RE.test(rpcChainIdHex) || BigInt(rpcChainIdHex) !== BigInt(chainId)) {
    return {
      ok: false,
      error: `Ethereum RPC chainId mismatch (expected ${chainId}).`,
    };
  }

  if (!receipt) {
    return {
      ok: false,
      error: "Ethereum transaction receipt not found yet. Wait for 12 confirmations and retry.",
    };
  }
  if (receipt.removed === true) {
    return { ok: false, error: "Ethereum transaction was removed due to a chain reorganization." };
  }
  if (receipt.status !== "0x1") {
    return { ok: false, error: "Ethereum transaction reverted on-chain." };
  }
  if (!receipt.blockNumber || !HEX_NUM_RE.test(receipt.blockNumber)) {
    return { ok: false, error: "Ethereum transaction is missing a confirmed block number." };
  }

  let latestBlockHex: string | null;
  let block: { timestamp?: string } | null;
  try {
    [latestBlockHex, block] = await Promise.all([
      jsonRpcPost<string | null>(rpcUrl, "eth_blockNumber", [], 12_000),
      jsonRpcPost<{ timestamp?: string } | null>(
        rpcUrl,
        "eth_getBlockByNumber",
        [receipt.blockNumber, false],
        12_000,
      ),
    ]);
  } catch (err) {
    return {
      ok: false,
      error: `Ethereum confirmation check failed: ${err instanceof Error ? err.message : "unknown error"}`,
    };
  }

  if (!latestBlockHex || !HEX_NUM_RE.test(latestBlockHex)) {
    return { ok: false, error: "Unable to verify Ethereum confirmation depth." };
  }
  const txBlockNum = BigInt(receipt.blockNumber);
  const latestBlockNum = BigInt(latestBlockHex);
  if (latestBlockNum < txBlockNum || latestBlockNum - txBlockNum < MIN_ETH_CONFIRMATIONS) {
    return {
      ok: false,
      error: "Ethereum transaction requires at least 12 confirmations before crediting.",
    };
  }

  if (!block?.timestamp || !HEX_NUM_RE.test(block.timestamp)) {
    return { ok: false, error: "Unable to verify Ethereum block timestamp." };
  }
  const blockTs = Number(BigInt(block.timestamp));
  const nowSec = Math.floor(Date.now() / 1000);
  if (
    !Number.isFinite(blockTs) ||
    nowSec - blockTs > MAX_DEPOSIT_AGE_SECONDS ||
    blockTs > nowSec + MAX_FUTURE_SKEW_SECONDS
  ) {
    return {
      ok: false,
      error: "Ethereum deposit transaction must be confirmed within the last 24 hours.",
    };
  }

  let received = BigInt(0);
  let donor = receipt.from?.toLowerCase() ?? "";

  for (const log of receipt.logs ?? []) {
    if (log.removed === true) continue;
    if (log.address?.toLowerCase() !== usdcContract) continue;
    const topics = log.topics ?? [];
    if (topics.length < 3) continue;
    if (topics[0]?.toLowerCase() !== ERC20_TRANSFER_TOPIC) continue;
    const fromAddr = decodeTopicAddress(topics[1]);
    const toAddr = decodeTopicAddress(topics[2]);
    if (toAddr !== recipient || fromAddr === recipient) continue;
    if (!log.data || !/^0x[0-9a-fA-F]+$/.test(log.data)) continue;

    const amount = BigInt(log.data);
    if (amount > BigInt(0)) {
      received += amount;
      if (fromAddr) donor = fromAddr;
    }
  }

  if (received <= BigInt(0)) {
    return {
      ok: false,
      error: `No incoming Ethereum USDC transfer to ${params.expectedRecipientAddress} was found in this transaction.`,
    };
  }

  return {
    ok: true,
    amountMicroUsdc: received,
    donorAddress: donor,
  };
}
