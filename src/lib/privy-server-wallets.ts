import { PrivyClient } from "@privy-io/node";
import { Connection, PublicKey, SendTransactionError, Transaction } from "@solana/web3.js";
import {
  createAssociatedTokenAccountIdempotentInstruction,
  createTransferInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import bs58 from "bs58";
import { createSolanaConnection, redactRpcError } from "@/lib/protocol/rpc";
import {
  MAX_SERVER_COMPUTE_UNIT_LIMIT,
  prependPriorityFeeInstructions,
  type HeliusPriorityLevel,
} from "@/lib/protocol/solana-priority-fee";
import { getPrivyUserEthWallets } from "@/lib/privy";
import {
  ETH_PRIZE_CHAIN_ID,
  ETH_USDC_ADDRESS,
  getEthFeeAddress,
  getEthPrizeTreasuryAddress,
  getSolanaFeeAddress,
  getSolanaPrizeTreasuryAddress,
  isValidEthAddress,
  isValidSolanaAddress,
  SOLANA_USDC_MINT,
} from "@/lib/prize-pools/config";

let cachedServerPrivyClient: { key: string; client: PrivyClient } | null = null;

function getPrivyServerClient(): PrivyClient {
  const appId = process.env.NEXT_PUBLIC_PRIVY_APP_ID?.trim();
  const appSecret = process.env.PRIVY_APP_SECRET?.trim();
  if (!appId || !appSecret) {
    throw new PreBroadcastError(
      "Privy server credentials (NEXT_PUBLIC_PRIVY_APP_ID / PRIVY_APP_SECRET) are not configured."
    );
  }
  const cacheKey = `${appId}\0${appSecret}`;
  if (cachedServerPrivyClient && cachedServerPrivyClient.key === cacheKey) {
    return cachedServerPrivyClient.client;
  }
  const client = new PrivyClient({ appId, appSecret });
  cachedServerPrivyClient = { key: cacheKey, client };
  return client;
}

/**
 * Thrown when a transaction was broadcast (or a broadcast request encountered an
 * ambiguous transport/confirmation timeout) and its final on-chain outcome is NOT
 * yet deterministically known. Callers MUST NEVER auto-refund balances on this error —
 * persist `txHash` immediately and reconcile on-chain asynchronously (C-V4-01).
 */
export class UnconfirmedBroadcastError extends Error {
  readonly txHash: string | null;
  readonly signature: string | null;
  readonly chain: "solana" | "ethereum";
  readonly lastValidBlockHeight?: number;
  readonly cause?: unknown;

  constructor(
    txHash: string | null,
    message: string,
    opts?: {
      chain?: "solana" | "ethereum";
      lastValidBlockHeight?: number;
      cause?: unknown;
    }
  ) {
    super(message);
    this.name = "UnconfirmedBroadcastError";
    this.txHash = txHash;
    this.signature = txHash;
    this.chain = opts?.chain ?? "solana";
    this.lastValidBlockHeight = opts?.lastValidBlockHeight;
    this.cause = opts?.cause;
  }
}

/**
 * Thrown strictly when a payout/transaction failed deterministically BEFORE broadcast
 * (e.g. validation error, missing config, preflight simulation rejection, or Privy 4xx)
 * or was confirmed on-chain with a non-null revert error. Callers may safely auto-refund.
 */
export class PreBroadcastError extends Error {
  readonly deterministicPreBroadcast = true;
  readonly cause?: unknown;

  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = "PreBroadcastError";
    this.cause = cause;
  }
}

/**
 * Returns true ONLY when an error is guaranteed to have failed deterministically without
 * transferring funds on-chain (safe to auto-refund). Ambiguous or unconfirmed broadcast
 * errors always return `false` to prevent double payouts (C-V4-01).
 */
export function isDeterministicPreBroadcastError(err: unknown): boolean {
  if (err instanceof UnconfirmedBroadcastError) return false;
  if (err instanceof PreBroadcastError) return true;
  if (
    err &&
    typeof err === "object" &&
    (err as { deterministicPreBroadcast?: unknown }).deterministicPreBroadcast === true
  ) {
    return true;
  }
  return false;
}

export type SolanaTxPriorityOptions = {
  computeUnitLimit?: number;
  maxMicroLamports?: number;
  maxComputeUnitLimit?: number;
  priorityLevel?: HeliusPriorityLevel;
  fallbackMicroLamports?: number | null;
};

function isDeterministicSolanaPreflightError(err: unknown): boolean {
  if (err instanceof SendTransactionError) return true;
  if (!(err instanceof Error)) return false;
  const msg = err.message.toLowerCase();
  if (
    msg.includes("simulation failed") ||
    msg.includes("attempt to debit") ||
    msg.includes("custom program error") ||
    msg.includes("blockhash not found") ||
    msg.includes("insufficient funds") ||
    msg.includes("accountnotfound") ||
    msg.includes("invalidaccountdata") ||
    msg.includes("transaction signature verification failure")
  ) {
    return true;
  }
  const code = (err as { code?: unknown }).code;
  if (code === -32002 || code === -32003 || code === -32602) {
    return true;
  }
  return false;
}

function getHttpStatusFromError(err: unknown): number | null {
  if (!err || typeof err !== "object") return null;
  const status = (err as { status?: unknown }).status;
  return typeof status === "number" && Number.isInteger(status) ? status : null;
}

export type PrivyServerWalletRef = {
  id: string;
  address: string;
};

/**
 * Returns the configured Privy Solana Server Wallet strictly reserved for user prize pools.
 * Set `PRIVY_SOLANA_PRIZE_WALLET_ID` + `NEXT_PUBLIC_SOLANA_PRIZE_TREASURY_ADDRESS` in Vercel.
 */
export function getPrivySolanaServerWallet(): PrivyServerWalletRef | null {
  const id = process.env.PRIVY_SOLANA_PRIZE_WALLET_ID?.trim();
  const address = getSolanaPrizeTreasuryAddress();
  if (!id || !address || !isValidSolanaAddress(address)) return null;
  return { id, address };
}

/**
 * Returns the configured Privy Ethereum Server Wallet strictly reserved for user prize pools.
 * Set `PRIVY_ETH_PRIZE_WALLET_ID` + `NEXT_PUBLIC_ETH_PRIZE_TREASURY_ADDRESS` in Vercel.
 */
export function getPrivyEthServerWallet(): PrivyServerWalletRef | null {
  const id = process.env.PRIVY_ETH_PRIZE_WALLET_ID?.trim();
  const address = getEthPrizeTreasuryAddress();
  if (!id || !address || !isValidEthAddress(address)) return null;
  return { id, address };
}

/**
 * Returns the dedicated Privy Solana Server Wallet for Comment Protocol 3.5% revenue.
 * Set `PRIVY_SOLANA_REVENUE_WALLET_ID` + `NEXT_PUBLIC_SOLANA_FEE_ADDRESS` in Vercel.
 */
export function getPrivySolanaRevenueServerWallet(): PrivyServerWalletRef | null {
  const id = process.env.PRIVY_SOLANA_REVENUE_WALLET_ID?.trim();
  const address = getSolanaFeeAddress();
  if (!id || !address || !isValidSolanaAddress(address)) return null;
  return { id, address };
}

/**
 * Returns the dedicated Privy Ethereum Server Wallet for Comment Protocol 3.5% revenue.
 * Set `PRIVY_ETH_REVENUE_WALLET_ID` + `NEXT_PUBLIC_ETH_FEE_ADDRESS` in Vercel.
 */
export function getPrivyEthRevenueServerWallet(): PrivyServerWalletRef | null {
  const id = process.env.PRIVY_ETH_REVENUE_WALLET_ID?.trim();
  const address = getEthFeeAddress();
  if (!id || !address || !isValidEthAddress(address)) return null;
  return { id, address };
}

/**
 * Checks whether a Solana wallet already has an initialized USDC Associated Token Account.
 * Used by withdrawals to prevent server-wallet SOL rent drain loops (C-V4-02).
 */
export async function checkSolanaUsdcAtaExists(
  ownerAddress: string,
  connection?: Connection
): Promise<{ ok: true; exists: boolean; ata: string } | { ok: false; error: string }> {
  if (!isValidSolanaAddress(ownerAddress)) {
    return { ok: false, error: "Invalid Solana destination wallet address." };
  }
  const conn = connection ?? createSolanaConnection("confirmed", 15_000);
  const ownerPk = new PublicKey(ownerAddress);
  const mintPk = new PublicKey(SOLANA_USDC_MINT);
  const ata = getAssociatedTokenAddressSync(mintPk, ownerPk, true);
  try {
    const info = await conn.getAccountInfo(ata, "confirmed");
    return { ok: true, exists: info !== null, ata: ata.toBase58() };
  } catch (err) {
    return {
      ok: false,
      error: `Failed to check Solana USDC token account: ${redactRpcError(err)}`,
    };
  }
}

/**
 * Signs a Solana transaction via the Privy Solana Server Wallet and broadcasts it on
 * our configured `SOLANA_RPC_URL` (used for both automated USDC claims and Multi-Splitter sync).
 *
 * Throws `UnconfirmedBroadcastError` (carrying `signature`/`txHash` and `lastValidBlockHeight`)
 * whenever confirmation times out or encounters an uncertain transport failure after broadcast
 * so callers NEVER auto-refund an in-flight payout (C-V4-01).
 */
export async function signAndSendSolanaTxViaPrivy(
  tx: Transaction,
  connection?: Connection,
  options?: SolanaTxPriorityOptions
): Promise<string> {
  const wallet = getPrivySolanaServerWallet();
  if (!wallet) {
    throw new PreBroadcastError(
      "Privy Solana Server Wallet is not configured yet (set PRIVY_SOLANA_PRIZE_WALLET_ID)."
    );
  }
  const conn = connection ?? createSolanaConnection("confirmed", 20_000);
  const payerPk = new PublicKey(wallet.address);

  const requestedCu = options?.computeUnitLimit ?? 250_000;
  const maxCu =
    options?.maxComputeUnitLimit ??
    (requestedCu > 400_000 ? MAX_SERVER_COMPUTE_UNIT_LIMIT : undefined);

  await prependPriorityFeeInstructions(tx, {
    rpcUrl: conn.rpcEndpoint,
    feePayer: payerPk,
    computeUnitLimit: requestedCu,
    maxComputeUnitLimit: maxCu,
    maxMicroLamports: options?.maxMicroLamports,
    priorityLevel: options?.priorityLevel,
    fallbackMicroLamports: options?.fallbackMicroLamports,
  });

  let blockhash: string;
  let lastValidBlockHeight: number;
  try {
    const latest = await conn.getLatestBlockhash("confirmed");
    blockhash = latest.blockhash;
    lastValidBlockHeight = latest.lastValidBlockHeight;
  } catch (err) {
    throw new PreBroadcastError(
      `Failed to fetch Solana blockhash before broadcast: ${redactRpcError(err)}`,
      err
    );
  }

  tx.feePayer = payerPk;
  tx.recentBlockhash = blockhash;

  const serialized = tx.serialize({
    requireAllSignatures: false,
    verifySignatures: false,
  });

  let signedBytes: Buffer;
  try {
    const privy = getPrivyServerClient();
    const signed = await privy.wallets().solana().signTransaction(wallet.id, {
      transaction: new Uint8Array(serialized),
    });
    signedBytes = Buffer.from(signed.signed_transaction, "base64");
  } catch (err) {
    if (err instanceof PreBroadcastError) throw err;
    throw new PreBroadcastError(
      `Privy Solana signing failed before broadcast: ${redactRpcError(err)}`,
      err
    );
  }

  // Extract deterministic Ed25519 signature BEFORE sendRawTransaction so even a dropped
  // HTTP response during broadcast still yields a reconcilable signature.
  let precomputedSig: string | null = null;
  try {
    const parsedSigned = Transaction.from(signedBytes);
    if (parsedSigned.signature && parsedSigned.signature.length === 64) {
      precomputedSig = bs58.encode(parsedSigned.signature);
    }
  } catch {
    // Fallback to sendRawTransaction return value
  }

  let sig: string;
  try {
    sig = await conn.sendRawTransaction(signedBytes, {
      skipPreflight: false,
      preflightCommitment: "confirmed",
    });
  } catch (sendErr) {
    if (isDeterministicSolanaPreflightError(sendErr)) {
      throw new PreBroadcastError(
        `Solana transaction rejected before broadcast: ${redactRpcError(sendErr)}`,
        sendErr
      );
    }
    throw new UnconfirmedBroadcastError(
      precomputedSig,
      `Solana transaction broadcast encountered an uncertain transport error: ${redactRpcError(sendErr)}`,
      {
        chain: "solana",
        lastValidBlockHeight,
        cause: sendErr,
      }
    );
  }

  let conf;
  try {
    conf = await conn.confirmTransaction(
      { signature: sig, blockhash, lastValidBlockHeight },
      "confirmed"
    );
  } catch (confirmErr) {
    throw new UnconfirmedBroadcastError(
      sig,
      `Solana transaction ${sig} was broadcast but confirmation timed out or errored: ${redactRpcError(confirmErr)}`,
      {
        chain: "solana",
        lastValidBlockHeight,
        cause: confirmErr,
      }
    );
  }

  if (conf.value.err) {
    // Confirmed on-chain with a non-null error: transaction definitively reverted without moving USDC.
    throw new PreBroadcastError(
      `Solana transaction failed on-chain (${sig}): ${JSON.stringify(conf.value.err)}`
    );
  }
  return sig;
}

/**
 * Verifies whether a Privy user has a linked Ethereum wallet matching `ethAddress` (case-insensitive).
 */
export async function verifyPrivyUserOwnsEthWallet(
  privyDid: string,
  ethAddress: string
): Promise<boolean> {
  const did = privyDid.trim();
  const target = ethAddress.trim().toLowerCase();
  if (!did || !target || !isValidEthAddress(target)) return false;
  try {
    const wallets = await getPrivyUserEthWallets(did, true);
    return wallets.some((w) => w.toLowerCase() === target);
  } catch {
    return false;
  }
}

/**
 * Sends SPL USDC from the Privy Solana Server Wallet to a winning commenter's Solana address.
 */
export async function sendSolanaUsdcFromPrivyServerWallet(params: {
  destinationOwner: string;
  amountMicroUsdc: bigint;
  /** When true, requires recipient USDC ATA to already exist and never pays server SOL rent (C-V4-02). */
  requireExistingAta?: boolean;
}): Promise<string> {
  const wallet = getPrivySolanaServerWallet();
  if (!wallet) {
    throw new PreBroadcastError(
      "Privy Solana Server Wallet is not configured (set PRIVY_SOLANA_PRIZE_WALLET_ID)."
    );
  }
  if (!isValidSolanaAddress(params.destinationOwner)) {
    throw new PreBroadcastError("Invalid Solana destination wallet address.");
  }
  if (params.amountMicroUsdc <= BigInt(0)) {
    throw new PreBroadcastError("Payout amount must be positive.");
  }

  const conn = createSolanaConnection("confirmed", 20_000);
  const fromPk = new PublicKey(wallet.address);
  const toPk = new PublicKey(params.destinationOwner);
  const mintPk = new PublicKey(SOLANA_USDC_MINT);

  const fromAta = getAssociatedTokenAddressSync(mintPk, fromPk, false);
  const toAta = getAssociatedTokenAddressSync(mintPk, toPk, true);

  const tx = new Transaction();
  if (params.requireExistingAta) {
    const ataCheck = await checkSolanaUsdcAtaExists(params.destinationOwner, conn);
    if (!ataCheck.ok) {
      throw new PreBroadcastError(ataCheck.error);
    }
    if (!ataCheck.exists) {
      throw new PreBroadcastError(
        "Destination Solana wallet does not have an initialized USDC token account yet."
      );
    }
    tx.add(createTransferInstruction(fromAta, toAta, fromPk, params.amountMicroUsdc));
  } else {
    tx.add(
      createAssociatedTokenAccountIdempotentInstruction(fromPk, toAta, toPk, mintPk),
      createTransferInstruction(fromAta, toAta, fromPk, params.amountMicroUsdc)
    );
  }

  return signAndSendSolanaTxViaPrivy(tx, conn, {
    computeUnitLimit: params.requireExistingAta ? 100_000 : 120_000,
  });
}

function encodeErc20TransferCalldata(toAddress: string, amountMicro: bigint): `0x${string}` {
  const clean = toAddress.trim().toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(clean)) {
    throw new PreBroadcastError("Invalid Ethereum destination address.");
  }
  const toPadded = clean.slice(2).padStart(64, "0");
  const amtHex = amountMicro.toString(16).padStart(64, "0");
  return `0xa9059cbb${toPadded}${amtHex}` as `0x${string}`;
}

/**
 * Sends ERC-20 USDC from the Privy Ethereum Server Wallet to a winning commenter's Ethereum address.
 * Passes Privy's `idempotency_key` when supplied and distinguishes deterministic pre-broadcast
 * rejections (HTTP 400/401/403/404/422/429) from ambiguous transport/timeout errors (C-V4-01).
 */
export async function sendEthUsdcFromPrivyServerWallet(params: {
  destinationAddress: string;
  amountMicroUsdc: bigint;
  chainId?: number;
  idempotencyKey?: string;
}): Promise<string> {
  const wallet = getPrivyEthServerWallet();
  if (!wallet) {
    throw new PreBroadcastError(
      "Privy Ethereum Server Wallet is not configured yet (set PRIVY_ETH_PRIZE_WALLET_ID)."
    );
  }
  if (!isValidEthAddress(params.destinationAddress)) {
    throw new PreBroadcastError("Invalid Ethereum destination wallet address.");
  }
  if (params.amountMicroUsdc <= BigInt(0)) {
    throw new PreBroadcastError("Payout amount must be positive.");
  }

  const chainId = params.chainId ?? ETH_PRIZE_CHAIN_ID;
  const calldata = encodeErc20TransferCalldata(
    params.destinationAddress,
    params.amountMicroUsdc
  );

  const privy = getPrivyServerClient();
  let res: { hash?: string };
  try {
    res = await privy.wallets().ethereum().sendTransaction(wallet.id, {
      caip2: `eip155:${chainId}`,
      ...(params.idempotencyKey ? { idempotency_key: params.idempotencyKey } : {}),
      params: {
        transaction: {
          to: ETH_USDC_ADDRESS,
          data: calldata,
          value: "0x0",
        },
      },
    });
  } catch (err) {
    const httpStatus = getHttpStatusFromError(err);
    // Deterministic pre-broadcast rejection by Privy API (validation, auth, policy, rate limit)
    if (
      httpStatus !== null &&
      (httpStatus === 400 ||
        httpStatus === 401 ||
        httpStatus === 403 ||
        httpStatus === 404 ||
        httpStatus === 422 ||
        httpStatus === 429)
    ) {
      throw new PreBroadcastError(
        `Ethereum payout rejected before broadcast (HTTP ${httpStatus}): ${redactRpcError(err)}`,
        err
      );
    }
    // 408, 409, 5xx, network timeout, or connection reset: tx may already be broadcast!
    throw new UnconfirmedBroadcastError(
      null,
      `Ethereum payout encountered an ambiguous transport error: ${redactRpcError(err)}`,
      {
        chain: "ethereum",
        cause: err,
      }
    );
  }

  if (!res.hash) {
    throw new UnconfirmedBroadcastError(
      null,
      "Privy Ethereum Server Wallet did not return a transaction hash.",
      { chain: "ethereum" }
    );
  }
  return res.hash;
}

/**
 * Provisions a brand-new pair of dedicated Privy Server Wallets (Solana + Ethereum)
 * strictly for Comment Protocol Prize Pool reserves & automated payouts.
 */
export async function provisionPrivyPrizeServerWallets(): Promise<{
  solana: PrivyServerWalletRef;
  ethereum: PrivyServerWalletRef;
}> {
  const privy = getPrivyServerClient();
  const [sol, eth] = await Promise.all([
    privy.wallets().create({ chain_type: "solana" }),
    privy.wallets().create({ chain_type: "ethereum" }),
  ]);
  return {
    solana: { id: sol.id, address: sol.address },
    ethereum: { id: eth.id, address: eth.address },
  };
}
