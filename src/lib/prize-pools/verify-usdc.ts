import { PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { jsonRpcPost, solanaRpc } from "@/lib/solana-json-rpc";
import { getEvmRpcUrl } from "@/lib/evm-chains";
import { isValidSolanaSignature } from "@/lib/protocol/tips";
import { redactRpcError } from "@/lib/protocol/rpc";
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

type AccountKeyEntry = string | { pubkey?: string; signer?: boolean };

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
      accountKeys?: AccountKeyEntry[];
    };
  };
};

export type VerifyDepositFailureCode = "not_confirmed" | "failed" | "mismatch";

export type VerifiedDeposit =
  | {
      ok: true;
      amountMicroUsdc: bigint;
      donorAddress: string;
    }
  | {
      ok: false;
      code: VerifyDepositFailureCode;
      error: string;
    };

function resolveAllAccountKeys(tx: SolanaTxResult): string[] {
  const keys: string[] = [];
  for (const entry of tx.transaction?.message?.accountKeys ?? []) {
    if (typeof entry === "string") {
      keys.push(entry);
    } else if (typeof entry?.pubkey === "string") {
      keys.push(entry.pubkey);
    } else {
      keys.push("");
    }
  }
  for (const addr of tx.meta?.loadedAddresses?.writable ?? []) {
    keys.push(typeof addr === "string" ? addr : "");
  }
  for (const addr of tx.meta?.loadedAddresses?.readonly ?? []) {
    keys.push(typeof addr === "string" ? addr : "");
  }
  return keys;
}

function extractTxSigners(tx: SolanaTxResult): {
  signers: Set<string>;
  hasExplicitSignerFlags: boolean;
} {
  const staticKeys = tx.transaction?.message?.accountKeys ?? [];
  const signers = new Set<string>();
  let hasExplicitSignerFlags = false;
  for (const entry of staticKeys) {
    if (entry && typeof entry === "object" && typeof entry.signer === "boolean") {
      hasExplicitSignerFlags = true;
      if (entry.signer && typeof entry.pubkey === "string" && entry.pubkey) {
        signers.add(entry.pubkey);
      }
    }
  }
  if (!hasExplicitSignerFlags && staticKeys.length > 0) {
    const first = staticKeys[0];
    const feePayer = typeof first === "string" ? first : first?.pubkey;
    if (feePayer) signers.add(feePayer);
  }
  return { signers, hasExplicitSignerFlags };
}

/**
 * Verifies an SPL USDC deposit on Solana by checking finalized token balance deltas
 * strictly on the recipient's canonical USDC ATA (`expectedAta`), resolving full v0
 * ALT account keys, inspecting `preTokenBalances` for closed sender accounts, and
 * verifying that `donorAddress` is a transaction signer (H-V4-17, H-V4-20, H-V4-05).
 */
export async function verifySolanaUsdcDeposit(params: {
  txSignature: string;
  expectedRecipientOwner: string;
  expectedRecipientAta?: string | null;
  usdcMint?: string;
}): Promise<VerifiedDeposit> {
  const sig = params.txSignature.trim();
  if (!isValidSolanaSignature(sig)) {
    return {
      ok: false,
      code: "mismatch",
      error: "Invalid Solana transaction signature format.",
    };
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
      return {
        ok: false,
        code: "mismatch",
        error: "Invalid Solana recipient configuration.",
      };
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
      code: "not_confirmed",
      error: `Solana RPC lookup failed: ${redactRpcError(err)}`,
    };
  }

  if (!tx) {
    return {
      ok: false,
      code: "not_confirmed",
      error: "Solana transaction is not finalized yet. Wait a few seconds and retry.",
    };
  }
  if (tx.meta?.err != null) {
    return {
      ok: false,
      code: "failed",
      error: "Solana transaction failed on-chain.",
    };
  }
  if (typeof tx.blockTime !== "number" || !Number.isFinite(tx.blockTime)) {
    return {
      ok: false,
      code: "mismatch",
      error: "Solana transaction is missing a finalized block timestamp.",
    };
  }
  const nowSec = Math.floor(Date.now() / 1000);
  if (
    nowSec - tx.blockTime > MAX_DEPOSIT_AGE_SECONDS ||
    tx.blockTime > nowSec + MAX_FUTURE_SKEW_SECONDS
  ) {
    return {
      ok: false,
      code: "mismatch",
      error: "Solana deposit transaction must be finalized within the last 24 hours.",
    };
  }

  // H-V4-20: Resolve full v0 account keys (static accountKeys + meta.loadedAddresses)
  const allKeys = resolveAllAccountKeys(tx);
  const { signers } = extractTxSigners(tx);

  const preMap = new Map<number, { amount: bigint; owner?: string }>();
  for (const b of tx.meta?.preTokenBalances ?? []) {
    if (b.mint === mint && b.uiTokenAmount?.amount) {
      preMap.set(b.accountIndex, {
        amount: BigInt(b.uiTokenAmount.amount),
        owner: b.owner,
      });
    }
  }

  const postMap = new Map<number, { amount: bigint; owner?: string }>();
  for (const b of tx.meta?.postTokenBalances ?? []) {
    if (b.mint === mint && b.uiTokenAmount?.amount) {
      postMap.set(b.accountIndex, {
        amount: BigInt(b.uiTokenAmount.amount),
        owner: b.owner,
      });
    }
  }

  // Union of all token account indices across pre AND post balances (handles closed sender ATAs!)
  const allTokenIndices = new Set<number>([...preMap.keys(), ...postMap.keys()]);

  let receivedDelta = BigInt(0);
  let biggestSignerOutflow = BigInt(0);
  let biggestAnyOutflow = BigInt(0);
  let signerDonor = "";
  let anyDonor = "";

  for (const idx of allTokenIndices) {
    const preEntry = preMap.get(idx);
    const postEntry = postMap.get(idx);
    const preAmt = preEntry?.amount ?? BigInt(0);
    const postAmt = postEntry?.amount ?? BigInt(0);
    const delta = postAmt - preAmt;
    const owner = postEntry?.owner ?? preEntry?.owner ?? "";
    const acctPubkey = idx >= 0 && idx < allKeys.length ? allKeys[idx] : "";

    // H-V4-20: Require net positive delta STRICTLY on canonical expectedAta
    if (acctPubkey === expectedAta) {
      receivedDelta += delta;
    } else if (delta < BigInt(0)) {
      const outflow = -delta;
      if (owner && signers.has(owner) && outflow > biggestSignerOutflow) {
        biggestSignerOutflow = outflow;
        signerDonor = owner;
      }
      if (owner && outflow > biggestAnyOutflow) {
        biggestAnyOutflow = outflow;
        anyDonor = owner;
      }
    }
  }

  if (receivedDelta <= BigInt(0)) {
    return {
      ok: false,
      code: "mismatch",
      error: `No incoming Solana USDC transfer to ${params.expectedRecipientOwner} was found in this transaction.`,
    };
  }

  const feePayer = allKeys[0] || "";
  const donorAddress = signerDonor || (anyDonor && signers.size === 0 ? anyDonor : "") || feePayer;

  // H-V4-20: Verify donorAddress is an actual transaction signer
  if (!donorAddress || (signers.size > 0 && !signers.has(donorAddress))) {
    return {
      ok: false,
      code: "mismatch",
      error: "Solana deposit sender must be a transaction signer.",
    };
  }

  // If a USDC outflow came from a specific token owner, verify that donor is a signer
  if (anyDonor && !signerDonor && signers.size > 0 && !signers.has(anyDonor)) {
    return {
      ok: false,
      code: "mismatch",
      error: "Solana USDC outflow account owner must be a transaction signer.",
    };
  }

  return {
    ok: true,
    amountMicroUsdc: receivedDelta,
    donorAddress,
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
 * `receipt.removed !== true`, `>= 12` confirmations, `<= 24h` freshness, and
 * rejecting multi-sender incoming Transfer bundles (H-V4-17, H-V4-20, H-V4-05).
 */
export async function verifyEthUsdcDeposit(params: {
  txHash: string;
  expectedRecipientAddress: string;
  usdcContract?: string;
  chainId?: number;
}): Promise<VerifiedDeposit> {
  const hash = params.txHash.trim();
  if (!/^0x[0-9a-fA-F]{64}$/.test(hash)) {
    return {
      ok: false,
      code: "mismatch",
      error: "Invalid Ethereum transaction hash format.",
    };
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
      code: "not_confirmed",
      error: `Ethereum RPC lookup failed: ${redactRpcError(err)}`,
    };
  }

  if (!rpcChainIdHex || !HEX_NUM_RE.test(rpcChainIdHex) || BigInt(rpcChainIdHex) !== BigInt(chainId)) {
    return {
      ok: false,
      code: "mismatch",
      error: `Ethereum RPC chainId mismatch (expected ${chainId}).`,
    };
  }

  if (!receipt) {
    return {
      ok: false,
      code: "not_confirmed",
      error: "Ethereum transaction receipt not found yet. Wait for 12 confirmations and retry.",
    };
  }
  if (receipt.removed === true) {
    return {
      ok: false,
      code: "failed",
      error: "Ethereum transaction was removed due to a chain reorganization.",
    };
  }
  if (receipt.status !== "0x1") {
    return {
      ok: false,
      code: "failed",
      error: "Ethereum transaction reverted on-chain.",
    };
  }
  if (!receipt.blockNumber || !HEX_NUM_RE.test(receipt.blockNumber)) {
    return {
      ok: false,
      code: "mismatch",
      error: "Ethereum transaction is missing a confirmed block number.",
    };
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
      code: "not_confirmed",
      error: `Ethereum confirmation check failed: ${redactRpcError(err)}`,
    };
  }

  if (!latestBlockHex || !HEX_NUM_RE.test(latestBlockHex)) {
    return {
      ok: false,
      code: "not_confirmed",
      error: "Unable to verify Ethereum confirmation depth.",
    };
  }
  const txBlockNum = BigInt(receipt.blockNumber);
  const latestBlockNum = BigInt(latestBlockHex);
  if (latestBlockNum < txBlockNum || latestBlockNum - txBlockNum < MIN_ETH_CONFIRMATIONS) {
    return {
      ok: false,
      code: "not_confirmed",
      error: "Ethereum transaction requires at least 12 confirmations before crediting.",
    };
  }

  if (!block?.timestamp || !HEX_NUM_RE.test(block.timestamp)) {
    return {
      ok: false,
      code: "mismatch",
      error: "Unable to verify Ethereum block timestamp.",
    };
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
      code: "mismatch",
      error: "Ethereum deposit transaction must be confirmed within the last 24 hours.",
    };
  }

  let received = BigInt(0);
  const incomingSenders = new Set<string>();

  for (const log of receipt.logs ?? []) {
    if (log.removed === true) continue;
    if (log.address?.toLowerCase() !== usdcContract) continue;
    const topics = log.topics ?? [];
    if (topics.length < 3) continue;
    if (topics[0]?.toLowerCase() !== ERC20_TRANSFER_TOPIC) continue;
    const fromAddr = decodeTopicAddress(topics[1]);
    const toAddr = decodeTopicAddress(topics[2]);
    if (toAddr !== recipient || !fromAddr || fromAddr === recipient) continue;
    if (!log.data || !/^0x[0-9a-fA-F]+$/.test(log.data)) continue;

    const amount = BigInt(log.data);
    if (amount > BigInt(0)) {
      received += amount;
      incomingSenders.add(fromAddr);
    }
  }

  if (received <= BigInt(0) || incomingSenders.size === 0) {
    return {
      ok: false,
      code: "mismatch",
      error: `No incoming Ethereum USDC transfer to ${params.expectedRecipientAddress} was found in this transaction.`,
    };
  }

  // H-V4-20: Reject multi-sender ERC-4337 / multicall bundles to prevent victim transfer hijacking
  if (incomingSenders.size > 1) {
    return {
      ok: false,
      code: "mismatch",
      error: "Multi-sender batched Ethereum USDC deposits are not supported.",
    };
  }

  const donor = Array.from(incomingSenders)[0];

  return {
    ok: true,
    amountMicroUsdc: received,
    donorAddress: donor,
  };
}
