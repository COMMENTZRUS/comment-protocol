import crypto from "node:crypto";
import bs58 from "bs58";
import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  sendAndConfirmTransaction,
  type Commitment,
} from "@solana/web3.js";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { createSolanaConnection, redactRpcError } from "@/lib/protocol/rpc";
import {
  MAX_SERVER_COMPUTE_UNIT_LIMIT,
  prependPriorityFeeInstructions,
} from "@/lib/protocol/solana-priority-fee";
import {
  getPrivySolanaServerWallet,
  signAndSendSolanaTxViaPrivy,
  type SolanaTxPriorityOptions,
} from "@/lib/privy-server-wallets";
import {
  computeTopicHash,
  getSolanaSplitterProgramId,
  isValidSolanaAddress,
  SOLANA_USDC_MINT,
} from "./config";
import {
  MAX_SNAPSHOT_MERKLE_DEPTH,
  REPUTATION_LEAF_V1_LEN,
  hexToBytes,
  isValidEpochYyyymmdd,
} from "@/lib/protocol/reputation-leaf";

/** Exact on-chain byte length of `PrizePoolState` & `UserShareState` in `contracts/multisplitter/solana/programs/usdc-prize-splitter/src/lib.rs`. */
const PRIZE_POOL_STATE_LEN = 8 + 32 * 4 + 2 + 8 * 2 + 16 * 6 + 8 + 1 + 1; // 260 bytes
const USER_SHARE_STATE_LEN = 8 + 1 + 32 + 32 + 8 + 16 + 16 + 16 + 1; // 130 bytes
const USER_SHARE_POOL_OFFSET = 9;
const USER_SHARE_USER_OFFSET = 41;
const USER_SHARE_SHARES_OFFSET = 73;
const USER_SHARE_ACCOUNT_DISC = crypto
  .createHash("sha256")
  .update("account:UserShareState")
  .digest()
  .subarray(0, 8);
const USER_SHARE_DISC_B58 = bs58.encode(USER_SHARE_ACCOUNT_DISC);
const PRIZE_POOL_ACCOUNT_DISC = crypto
  .createHash("sha256")
  .update("account:PrizePoolState")
  .digest()
  .subarray(0, 8);
const SPL_TOKEN_ACCOUNT_MIN_LEN = 165;
const SPLITTER_RPS_SCALE = BigInt("1000000000000000000"); // 1e18
const SPLITTER_BPS_DENOMINATOR = BigInt(10_000);
const SPLITTER_MAX_TOP_SLOTS = BigInt(30);
/** Minimum on-chain drip cooldown in `usdc-prize-splitter` (23 hours = 82,800s). */
export const SPLITTER_MIN_DRIP_INTERVAL_SECONDS = BigInt(82_800);

export interface DecodedPrizePoolState {
  owner: string;
  pendingOwner: string;
  usdcMint: string;
  dailyBps: number;
  totalUsers: bigint;
  totalShares: bigint;
  totalDonated: bigint;
  totalDistributed: bigint;
  totalWithdrawn: bigint;
  lastRecordedTotalReceived: bigint;
  unallocatedUsdc: bigint;
  lastRecordedRps: bigint;
  lastDripTs: bigint;
  bump: number;
  reserveBump: number;
}

export interface DecodedUserShareState {
  initialized: boolean;
  pool: string;
  user: string;
  shares: bigint;
  accrual: bigint;
  withdrawn: bigint;
  rpsAtLastChange: bigint;
  bump: number;
}

function readU128LE(buf: Buffer, offset: number): bigint {
  const lo = buf.readBigUInt64LE(offset);
  const hi = buf.readBigUInt64LE(offset + 8);
  return lo + (hi << BigInt(64));
}

export function decodePrizePoolState(data: Buffer): DecodedPrizePoolState | null {
  if (!data || data.length < PRIZE_POOL_STATE_LEN) return null;
  return {
    owner: new PublicKey(data.subarray(8, 40)).toBase58(),
    pendingOwner: new PublicKey(data.subarray(40, 72)).toBase58(),
    usdcMint: new PublicKey(data.subarray(72, 104)).toBase58(),
    dailyBps: data.readUInt16LE(136),
    totalUsers: data.readBigUInt64LE(138),
    totalShares: data.readBigUInt64LE(146),
    totalDonated: readU128LE(data, 154),
    totalDistributed: readU128LE(data, 170),
    totalWithdrawn: readU128LE(data, 186),
    lastRecordedTotalReceived: readU128LE(data, 202),
    unallocatedUsdc: readU128LE(data, 218),
    lastRecordedRps: readU128LE(data, 234),
    lastDripTs: data.readBigInt64LE(250),
    bump: data[258],
    reserveBump: data[259],
  };
}

export function decodeUserShareState(data: Buffer): DecodedUserShareState | null {
  if (!data || data.length < USER_SHARE_STATE_LEN) return null;
  return {
    initialized: data[8] === 1,
    pool: new PublicKey(data.subarray(9, 41)).toBase58(),
    user: new PublicKey(data.subarray(41, 73)).toBase58(),
    shares: data.readBigUInt64LE(73),
    accrual: readU128LE(data, 81),
    withdrawn: readU128LE(data, 97),
    rpsAtLastChange: readU128LE(data, 113),
    bump: data[129],
  };
}

export function decodeSplTokenAccountAmount(data: Buffer): bigint | null {
  if (!data || data.length < SPL_TOKEN_ACCOUNT_MIN_LEN) return null;
  return data.readBigUInt64LE(64);
}

/**
 * Exact off-chain mirror of `compute_drip_daily_amount` in `usdc-prize-splitter/src/lib.rs`:
 * `floor(floor(onChainReserveBal * dailyBps / 10000) * min(activeSlots, 30) / 30)`.
 */
export function computeExpectedOnChainDrip(
  onChainReserveBal: bigint,
  dailyBps: number,
  activeSlots: number
): bigint {
  if (onChainReserveBal <= BigInt(0) || !Number.isFinite(dailyBps) || dailyBps <= 0) {
    return BigInt(0);
  }
  if (!Number.isFinite(activeSlots) || activeSlots <= 0) {
    return BigInt(0);
  }
  const fullDaily =
    (onChainReserveBal * BigInt(Math.floor(dailyBps))) / SPLITTER_BPS_DENOMINATOR;
  const clampedSlots = BigInt(
    Math.min(Math.floor(activeSlots), Number(SPLITTER_MAX_TOP_SLOTS))
  );
  if (clampedSlots >= SPLITTER_MAX_TOP_SLOTS) {
    return fullDaily;
  }
  return (fullDaily * clampedSlots) / SPLITTER_MAX_TOP_SLOTS;
}

/**
 * Exact off-chain mirror of `available_allotment` + `compute_withdraw_amount(0)` in
 * `usdc-prize-splitter/src/lib.rs`, returning strictly withdrawable micro-USDC (`min(available, splitterBal)`).
 */
export function computeSplitterAvailableMicroUsdc(
  pool: Pick<
    DecodedPrizePoolState,
    "totalShares" | "totalWithdrawn" | "lastRecordedTotalReceived" | "lastRecordedRps"
  >,
  splitterVaultBalance: bigint,
  userShare: Pick<
    DecodedUserShareState,
    "initialized" | "shares" | "accrual" | "withdrawn" | "rpsAtLastChange"
  >
): bigint {
  if (!userShare.initialized || splitterVaultBalance <= BigInt(0)) return BigInt(0);

  let currentRps = pool.lastRecordedRps;
  if (pool.totalShares > BigInt(0)) {
    const totalReceived = splitterVaultBalance + pool.totalWithdrawn;
    const unaccounted =
      totalReceived > pool.lastRecordedTotalReceived
        ? totalReceived - pool.lastRecordedTotalReceived
        : BigInt(0);
    const deltaRps = (unaccounted * SPLITTER_RPS_SCALE) / pool.totalShares;
    currentRps = pool.lastRecordedRps + deltaRps;
  }

  const rpsDiff =
    currentRps > userShare.rpsAtLastChange
      ? currentRps - userShare.rpsAtLastChange
      : BigInt(0);
  const earned = (userShare.shares * rpsDiff) / SPLITTER_RPS_SCALE;
  const totalAccrued = userShare.accrual + earned;
  const available =
    totalAccrued > userShare.withdrawn
      ? totalAccrued - userShare.withdrawn
      : BigInt(0);
  if (available <= BigInt(0)) return BigInt(0);
  return available < splitterVaultBalance ? available : splitterVaultBalance;
}

export function isSolanaSplitterOperatorConfigured(fallbackKeypair: Keypair | null): boolean {
  return Boolean(getSolanaSplitterProgramId() && resolveSplitterOperator(fallbackKeypair));
}

/**
 * Reads the live on-chain SPL USDC balance of a pool's Multi-Splitter `reserve_vault` ATA.
 * Returns `0n` if the program is unconfigured or the reserve ATA does not exist yet; throws on RPC failure.
 */
export async function getSolanaPoolReserveVaultBalance(
  topicType: string,
  topicKey: string
): Promise<bigint> {
  const programIdStr = getSolanaSplitterProgramId();
  if (!programIdStr) return BigInt(0);
  const connection = createSolanaConnection("confirmed", 20_000);
  const programId = new PublicKey(programIdStr);
  const { reserveVault } = derivePoolPdas(programId, topicType, topicKey);
  const info = await connection.getAccountInfo(reserveVault);
  if (!info) return BigInt(0);
  return decodeSplTokenAccountAmount(info.data) ?? BigInt(0);
}

/**
 * Fetches live on-chain `PrizePoolState` and `reserve_vault` USDC balance in a single
 * batched RPC call so callers can verify `last_drip_ts + 82_800 <= now`, `owner`, and
 * `daily_bps` before committing `pending_sync` in DB (H-V4-21).
 */
export async function fetchOnChainPrizePoolState(
  topicType: string,
  topicKey: string,
  fallbackKeypair: Keypair | null = null
): Promise<{
  exists: boolean;
  splitterPda: string;
  poolState: DecodedPrizePoolState | null;
  reserveVaultBalance: bigint;
  operatorAddress: string | null;
} | null> {
  const programIdStr = getSolanaSplitterProgramId();
  if (!programIdStr) return null;
  const connection = createSolanaConnection("confirmed", 20_000);
  const programId = new PublicKey(programIdStr);
  const { poolPda, reserveVault } = derivePoolPdas(programId, topicType, topicKey);
  const signer = resolveSplitterOperator(fallbackKeypair);
  const [poolAcct, reserveAcct] = await connection.getMultipleAccountsInfo([
    poolPda,
    reserveVault,
  ]);
  const poolState =
    poolAcct &&
    poolAcct.data.length >= PRIZE_POOL_STATE_LEN &&
    poolAcct.data.subarray(0, 8).equals(PRIZE_POOL_ACCOUNT_DISC)
      ? decodePrizePoolState(poolAcct.data)
      : poolAcct
        ? decodePrizePoolState(poolAcct.data)
        : null;
  const reserveVaultBalance = reserveAcct
    ? decodeSplTokenAccountAmount(reserveAcct.data) ?? BigInt(0)
    : BigInt(0);
  return {
    exists: Boolean(poolAcct),
    splitterPda: poolPda.toBase58(),
    poolState,
    reserveVaultBalance,
    operatorAddress: signer?.publicKey.toBase58() ?? null,
  };
}

function anchorDiscriminator(name: string): Buffer {
  return crypto.createHash("sha256").update(`global:${name}`).digest().subarray(0, 8);
}

function encodeU64LE(value: bigint): Buffer {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64LE(value, 0);
  return buf;
}

function encodeU16LE(value: number): Buffer {
  const buf = Buffer.alloc(2);
  buf.writeUInt16LE(value, 0);
  return buf;
}

function encodeU32LE(value: number): Buffer {
  const buf = Buffer.alloc(4);
  buf.writeUInt32LE(value, 0);
  return buf;
}

/** Exact on-chain layout offsets for `PoolSnapshotState` (47 bytes) & `ReputationSnapshotEpoch` (1092 bytes). */
const POOL_SNAPSHOT_STATE_LEN = 47;
const POOL_SNAPSHOT_STATE_LAST_EPOCH_OFFSET = 40;
const REPUTATION_SNAPSHOT_EPOCH_LEN = 1092;
const REPUTATION_SNAPSHOT_PREV_EPOCH_OFFSET = 44;
const REPUTATION_SNAPSHOT_WINNER_COUNT_OFFSET = 117;
const REPUTATION_SNAPSHOT_WINNERS_OFFSET = 118;
const REPUTATION_SNAPSHOT_CLEARED_MASK_OFFSET = 1078;
const REPUTATION_SNAPSHOT_DRIPPED_OFFSET = 1082;
const MAX_SNAPSHOT_WINNERS = 30;

type SplitterOperator = {
  publicKey: PublicKey;
  send: (
    connection: Connection,
    tx: Transaction,
    options?: SolanaTxPriorityOptions
  ) => Promise<string>;
};

/**
 * Resolves the Solana Multi-Splitter operator signer:
 * 1. Prefers the Privy Solana Server Wallet (`PRIVY_SOLANA_PRIZE_WALLET_ID`), so the
 *    server wallet acts directly as the splitter admin/operator with zero raw private keys.
 * 2. Falls back to raw `Keypair` if provided and Privy Server Wallet is not configured yet.
 */
function resolveSplitterOperator(fallbackKeypair: Keypair | null): SplitterOperator | null {
  const privyWallet = getPrivySolanaServerWallet();
  if (privyWallet) {
    return {
      publicKey: new PublicKey(privyWallet.address),
      send: (connection, tx, options) =>
        signAndSendSolanaTxViaPrivy(tx, connection, options),
    };
  }
  if (fallbackKeypair) {
    return {
      publicKey: fallbackKeypair.publicKey,
      send: async (connection, tx, options) => {
        const requestedCu = options?.computeUnitLimit ?? 250_000;
        const maxCu =
          options?.maxComputeUnitLimit ??
          (requestedCu > 400_000 ? MAX_SERVER_COMPUTE_UNIT_LIMIT : undefined);
        await prependPriorityFeeInstructions(tx, {
          rpcUrl: connection.rpcEndpoint,
          feePayer: fallbackKeypair.publicKey,
          computeUnitLimit: requestedCu,
          maxComputeUnitLimit: maxCu,
          maxMicroLamports: options?.maxMicroLamports,
          priorityLevel: options?.priorityLevel,
          fallbackMicroLamports: options?.fallbackMicroLamports,
        });
        return sendAndConfirmTransaction(connection, tx, [fallbackKeypair], {
          commitment: "confirmed",
        });
      },
    };
  }
  return null;
}

export function deriveZkConfigPda(
  programId: PublicKey,
  poolPda: PublicKey
): PublicKey {
  const [pda] = PublicKey.findProgramAddressSync(
    [Buffer.from("zk_config"), poolPda.toBuffer()],
    programId
  );
  return pda;
}

/**
 * Builds `set_user_shares(new_shares)` matching either the live deployed 6-account
 * Mainnet binary (`SPLITTER_PROGRAM_V3 !== "true"`) or the upgraded V3 ABI
 * (`SPLITTER_PROGRAM_V3 === "true"`, with `zk_config` at index `[2]` and
 * `snapshot_state` at index `[7]`) (C-V4-06).
 */
export function buildSetUserSharesInstruction(params: {
  programId: PublicKey;
  owner: PublicKey;
  poolPda: PublicKey;
  userPk: PublicKey;
  userSharePda?: PublicKey;
  splitterVault: PublicKey;
  shares: bigint;
  programV3?: boolean;
}): TransactionInstruction {
  const userSharePda =
    params.userSharePda ?? deriveUserSharePda(params.programId, params.poolPda, params.userPk);
  const useV3 = params.programV3 ?? process.env.SPLITTER_PROGRAM_V3 === "true";

  const keys = useV3
    ? [
        { pubkey: params.owner, isSigner: true, isWritable: true },
        { pubkey: params.poolPda, isSigner: false, isWritable: true },
        {
          pubkey: deriveZkConfigPda(params.programId, params.poolPda),
          isSigner: false,
          isWritable: false,
        },
        { pubkey: params.userPk, isSigner: false, isWritable: false },
        { pubkey: userSharePda, isSigner: false, isWritable: true },
        { pubkey: params.splitterVault, isSigner: false, isWritable: false },
        { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
        {
          pubkey: deriveSnapshotStatePda(params.programId, params.poolPda),
          isSigner: false,
          isWritable: false,
        },
      ]
    : [
        { pubkey: params.owner, isSigner: true, isWritable: true },
        { pubkey: params.poolPda, isSigner: false, isWritable: true },
        { pubkey: params.userPk, isSigner: false, isWritable: false },
        { pubkey: userSharePda, isSigner: false, isWritable: true },
        { pubkey: params.splitterVault, isSigner: false, isWritable: false },
        { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      ];

  return new TransactionInstruction({
    programId: params.programId,
    keys,
    data: Buffer.concat([
      anchorDiscriminator("set_user_shares"),
      encodeU64LE(params.shares),
    ]),
  });
}

function deriveProtocolConfigPda(programId: PublicKey): PublicKey {
  const [configPda] = PublicKey.findProgramAddressSync(
    [Buffer.from("protocol_config")],
    programId
  );
  return configPda;
}

function derivePoolPdas(programId: PublicKey, topicType: string, topicKey: string) {
  const usdcMint = new PublicKey(SOLANA_USDC_MINT);
  const topicHash = computeTopicHash(topicType, topicKey);
  const [poolPda] = PublicKey.findProgramAddressSync(
    [Buffer.from("splitter"), topicHash],
    programId
  );
  const [reserveAuthority] = PublicKey.findProgramAddressSync(
    [Buffer.from("reserve"), topicHash],
    programId
  );
  const reserveVault = getAssociatedTokenAddressSync(usdcMint, reserveAuthority, true);
  const splitterVault = getAssociatedTokenAddressSync(usdcMint, poolPda, true);
  return { usdcMint, topicHash, poolPda, reserveAuthority, reserveVault, splitterVault };
}

/**
 * Ensures the one-time global `ProtocolConfig` PDA (`["protocol_config"]`) is initialized
 * with our Privy Solana Server Wallet as `admin` and canonical Solana Mainnet USDC as `usdc_mint`.
 */
export async function ensureProtocolConfigInitialized(
  connection: Connection,
  programId: PublicKey,
  signer: SplitterOperator
): Promise<{ configPda: PublicKey; initTxSig: string | null }> {
  const configPda = deriveProtocolConfigPda(programId);
  const existing = await connection.getAccountInfo(configPda);
  if (existing) {
    return { configPda, initTxSig: null };
  }

  const usdcMint = new PublicKey(SOLANA_USDC_MINT);
  const ix = new TransactionInstruction({
    programId,
    keys: [
      { pubkey: signer.publicKey, isSigner: true, isWritable: true },
      { pubkey: usdcMint, isSigner: false, isWritable: false },
      { pubkey: configPda, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: anchorDiscriminator("initialize_config"),
  });
  const txSig = await signer.send(connection, new Transaction().add(ix), {
    computeUnitLimit: 100_000,
  });
  return { configPda, initTxSig: txSig };
}

function buildInitializePoolInstruction(params: {
  programId: PublicKey;
  owner: PublicKey;
  configPda: PublicKey;
  usdcMint: PublicKey;
  topicHash: Buffer;
  dailyBps: number;
  poolPda: PublicKey;
  reserveAuthority: PublicKey;
  reserveVault: PublicKey;
  splitterVault: PublicKey;
}): TransactionInstruction {
  return new TransactionInstruction({
    programId: params.programId,
    keys: [
      { pubkey: params.owner, isSigner: true, isWritable: true },
      { pubkey: params.configPda, isSigner: false, isWritable: false },
      { pubkey: params.usdcMint, isSigner: false, isWritable: false },
      { pubkey: params.poolPda, isSigner: false, isWritable: true },
      { pubkey: params.reserveAuthority, isSigner: false, isWritable: false },
      { pubkey: params.reserveVault, isSigner: false, isWritable: true },
      { pubkey: params.splitterVault, isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: ASSOCIATED_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: Buffer.concat([
      anchorDiscriminator("initialize_pool"),
      params.topicHash,
      encodeU16LE(params.dailyBps),
    ]),
  });
}

function buildDepositUsdcInstruction(params: {
  programId: PublicKey;
  donor: PublicKey;
  poolPda: PublicKey;
  reserveAuthority: PublicKey;
  reserveVault: PublicKey;
  donorUsdcAta: PublicKey;
  amountMicroUsdc: bigint;
}): TransactionInstruction {
  return new TransactionInstruction({
    programId: params.programId,
    keys: [
      { pubkey: params.donor, isSigner: true, isWritable: true },
      { pubkey: params.poolPda, isSigner: false, isWritable: true },
      { pubkey: params.reserveAuthority, isSigner: false, isWritable: false },
      { pubkey: params.reserveVault, isSigner: false, isWritable: true },
      { pubkey: params.donorUsdcAta, isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: Buffer.concat([
      anchorDiscriminator("deposit_usdc"),
      encodeU64LE(params.amountMicroUsdc),
    ]),
  });
}

/**
 * Deploys / initializes an on-chain Solana USDC Multi-Splitter PDA (`initialize_pool`)
 * for a newly created domain or discussion topic, signed by the Privy Solana Server Wallet.
 * Idempotent: if the PDA already exists on-chain, returns its addresses with `txSig: null`.
 * Returns `null` cleanly if `NEXT_PUBLIC_SOLANA_PRIZE_SPLITTER_PROGRAM_ID` or operator is unset.
 */
export async function initializeSolanaMultiSplitterPool(params: {
  topicType: string;
  topicKey: string;
  dailyBps: number;
  operator: Keypair | null;
}): Promise<{
  splitterPda: string;
  reserveAuthorityPda: string;
  reserveVaultAta: string;
  splitterVaultAta: string;
  txSig: string | null;
} | null> {
  const programIdStr = getSolanaSplitterProgramId();
  const signer = resolveSplitterOperator(params.operator);
  if (!programIdStr || !signer) return null;

  const connection = createSolanaConnection("confirmed", 20_000);
  const programId = new PublicKey(programIdStr);
  const { configPda } = await ensureProtocolConfigInitialized(connection, programId, signer);
  const { usdcMint, topicHash, poolPda, reserveAuthority, reserveVault, splitterVault } =
    derivePoolPdas(programId, params.topicType, params.topicKey);

  const existing = await connection.getAccountInfo(poolPda);
  if (existing) {
    return {
      splitterPda: poolPda.toBase58(),
      reserveAuthorityPda: reserveAuthority.toBase58(),
      reserveVaultAta: reserveVault.toBase58(),
      splitterVaultAta: splitterVault.toBase58(),
      txSig: null,
    };
  }

  const initIx = buildInitializePoolInstruction({
    programId,
    owner: signer.publicKey,
    configPda,
    usdcMint,
    topicHash,
    dailyBps: params.dailyBps,
    poolPda,
    reserveAuthority,
    reserveVault,
    splitterVault,
  });
  const txSig = await signer.send(connection, new Transaction().add(initIx), {
    computeUnitLimit: 100_000,
  });

  return {
    splitterPda: poolPda.toBase58(),
    reserveAuthorityPda: reserveAuthority.toBase58(),
    reserveVaultAta: reserveVault.toBase58(),
    splitterVaultAta: splitterVault.toBase58(),
    txSig,
  };
}

/**
 * Forwards verified USDC (96.5% prize pool seed) from the Privy Solana Intake Server Wallet
 * into a domain's unique trustless `reserve_vault` PDA on the deployed `usdc-prize-splitter` program.
 * When the domain pool doesn't exist on-chain yet, atomically bundles `initialize_pool` + `deposit_usdc`
 * into ONE single Solana transaction.
 */
export async function depositUsdcToSolanaMultiSplitterPool(params: {
  topicType: string;
  topicKey: string;
  dailyBps: number;
  amountMicroUsdc: bigint;
  operator: Keypair | null;
}): Promise<{
  txSig: string;
  splitterPda: string;
  reserveAuthorityPda: string;
  reserveVaultAta: string;
  splitterVaultAta: string;
} | null> {
  const programIdStr = getSolanaSplitterProgramId();
  const signer = resolveSplitterOperator(params.operator);
  if (!programIdStr || !signer || params.amountMicroUsdc <= BigInt(0)) return null;

  const connection = createSolanaConnection("confirmed", 20_000);
  const programId = new PublicKey(programIdStr);
  const { configPda } = await ensureProtocolConfigInitialized(connection, programId, signer);
  const { usdcMint, topicHash, poolPda, reserveAuthority, reserveVault, splitterVault } =
    derivePoolPdas(programId, params.topicType, params.topicKey);

  const donorUsdcAta = getAssociatedTokenAddressSync(usdcMint, signer.publicKey, false);
  const tx = new Transaction();

  const existing = await connection.getAccountInfo(poolPda);
  if (!existing) {
    tx.add(
      buildInitializePoolInstruction({
        programId,
        owner: signer.publicKey,
        configPda,
        usdcMint,
        topicHash,
        dailyBps: params.dailyBps,
        poolPda,
        reserveAuthority,
        reserveVault,
        splitterVault,
      })
    );
  }

  tx.add(
    buildDepositUsdcInstruction({
      programId,
      donor: signer.publicKey,
      poolPda,
      reserveAuthority,
      reserveVault,
      donorUsdcAta,
      amountMicroUsdc: params.amountMicroUsdc,
    })
  );

  const txSig = await signer.send(connection, tx, {
    computeUnitLimit: existing ? 100_000 : 180_000,
  });
  return {
    txSig,
    splitterPda: poolPda.toBase58(),
    reserveAuthorityPda: reserveAuthority.toBase58(),
    reserveVaultAta: reserveVault.toBase58(),
    splitterVaultAta: splitterVault.toBase58(),
  };
}

const GPA_V2_PAGE_LIMIT = 1_000;
const GPA_V2_MAX_PAGES = 100;
const GPA_V2_TIMEOUT_MS = 12_000;

type GetProgramAccountsV2AccountEntry = {
  pubkey?: string;
  account?: {
    data?: [string, string] | string;
  };
};

type GetProgramAccountsV2Response = {
  result?: {
    accounts?: GetProgramAccountsV2AccountEntry[];
    paginationKey?: string | null;
  };
  error?: { code?: number; message?: string };
};

function decodeBase64AccountData(raw: unknown): Buffer | null {
  if (Buffer.isBuffer(raw)) return raw;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    return Buffer.from(trimmed, "base64");
  }
  if (Array.isArray(raw)) {
    if (raw.length < 2 || typeof raw[0] !== "string" || raw[1] !== "base64") {
      return null;
    }
    const trimmed = raw[0].trim();
    if (!trimmed) return null;
    return Buffer.from(trimmed, "base64");
  }
  return null;
}

function parseUserShareStateData(
  data: Buffer,
  expectedPoolPda?: PublicKey
): { userPk: string; shares: bigint } | null {
  // Exact 130-byte layout + 8-byte Anchor UserShareState discriminator + poolPda verification (M-V4-04)
  if (data.length !== USER_SHARE_STATE_LEN) return null;
  if (!data.subarray(0, 8).equals(USER_SHARE_ACCOUNT_DISC)) return null;
  if (
    expectedPoolPda &&
    !data
      .subarray(USER_SHARE_POOL_OFFSET, USER_SHARE_POOL_OFFSET + 32)
      .equals(expectedPoolPda.toBuffer())
  ) {
    return null;
  }
  const initialized = data[8] === 1;
  if (!initialized) return null;
  const userPk = new PublicKey(
    data.subarray(USER_SHARE_USER_OFFSET, USER_SHARE_USER_OFFSET + 32)
  ).toBase58();
  const shares = data.readBigUInt64LE(USER_SHARE_SHARES_OFFSET);
  if (shares <= BigInt(0)) return null;
  return { userPk, shares };
}

async function fetchActiveShareholdersViaGpaV2(
  rpcEndpoint: string,
  programId: PublicKey,
  poolPda: PublicKey,
  commitment: Commitment
): Promise<Map<string, bigint> | null> {
  const active = new Map<string, bigint>();
  const filters = [
    { dataSize: USER_SHARE_STATE_LEN },
    { memcmp: { offset: 0, bytes: USER_SHARE_DISC_B58 } },
    { memcmp: { offset: USER_SHARE_POOL_OFFSET, bytes: poolPda.toBase58() } },
  ];
  const seenKeys = new Set<string>();
  let paginationKey: string | undefined;

  for (let page = 0; page < GPA_V2_MAX_PAGES; page += 1) {
    const config: Record<string, unknown> = {
      commitment,
      encoding: "base64",
      limit: GPA_V2_PAGE_LIMIT,
      filters,
    };
    if (paginationKey) {
      config.paginationKey = paginationKey;
    }

    const res = await fetch(rpcEndpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: `gpa-v2-${page}`,
        method: "getProgramAccountsV2",
        params: [programId.toBase58(), config],
      }),
      cache: "no-store",
      signal: AbortSignal.timeout(GPA_V2_TIMEOUT_MS),
    });

    if (!res.ok) return null;
    const json = (await res.json()) as GetProgramAccountsV2Response;
    if (json.error || !json.result || !Array.isArray(json.result.accounts)) {
      return null;
    }

    for (const entry of json.result.accounts) {
      const data = decodeBase64AccountData(entry?.account?.data);
      // Fail closed to standard getProgramAccounts if any entry fails base64 decoding (M-V4-04)
      if (!data) return null;
      const parsed = parseUserShareStateData(data, poolPda);
      if (parsed) {
        active.set(parsed.userPk, parsed.shares);
      }
    }

    const nextKey =
      typeof json.result.paginationKey === "string" &&
      json.result.paginationKey.trim().length > 0
        ? json.result.paginationKey.trim()
        : undefined;

    // C-V4-04: Terminate strictly when !nextKey (Helius legitimately returns empty filtered pages with a non-null cursor)
    if (!nextKey) {
      return active;
    }
    if (seenKeys.has(nextKey)) {
      return null;
    }
    seenKeys.add(nextKey);
    paginationKey = nextKey;
  }

  // Hit page ceiling before cursor terminated — fall back to avoid partial reads.
  return null;
}

/**
 * Queries on-chain `UserShareState` accounts for a given pool PDA to discover every wallet
 * currently holding active shares (`shares > 0`), so dropped commenters from previous days
 * are cleanly reset to `shares = 0` before calling `drip_daily`.
 *
 * Uses Helius `getProgramAccountsV2` with cursor pagination when supported by the RPC,
 * falling back transparently to standard `connection.getProgramAccounts`.
 */
export async function fetchActiveOnChainShareholders(
  connection: Connection,
  programId: PublicKey,
  poolPda: PublicKey
): Promise<Map<string, bigint>> {
  const commitment: Commitment = connection.commitment ?? "confirmed";
  const rpcEndpoint = connection.rpcEndpoint?.trim();
  if (rpcEndpoint) {
    try {
      const v2Result = await fetchActiveShareholdersViaGpaV2(
        rpcEndpoint,
        programId,
        poolPda,
        commitment
      );
      if (v2Result !== null) {
        return v2Result;
      }
    } catch {
      // Fall through to standard getProgramAccounts on non-Helius RPCs or network errors.
    }
  }

  const active = new Map<string, bigint>();
  const accounts = await connection.getProgramAccounts(programId, {
    commitment,
    filters: [
      { dataSize: USER_SHARE_STATE_LEN },
      { memcmp: { offset: 0, bytes: USER_SHARE_DISC_B58 } },
      { memcmp: { offset: USER_SHARE_POOL_OFFSET, bytes: poolPda.toBase58() } },
    ],
  });

  for (const acct of accounts) {
    const parsed = parseUserShareStateData(acct.account.data, poolPda);
    if (parsed) {
      active.set(parsed.userPk, parsed.shares);
    }
  }
  return active;
}

/**
 * Syncs Top-30 commenter share weights to the deployed Solana USDC Multi-Splitter
 * program (`contracts/multisplitter/solana`) using the Privy Solana Server Wallet:
 * 1. Ensures `ProtocolConfig` & domain `pool` PDA exist on-chain.
 * 2. Reads current on-chain active shareholders and resets dropped wallets to `shares = 0`
 *    while setting today's Top-30 commenters to `shares = 1` (preserving prior days' accrued USDC).
 * 3. Triggers `drip_daily` (1% pro-rata from Reserve Vault ATA -> Splitter Vault ATA).
 *
 * Returns null cleanly if `NEXT_PUBLIC_SOLANA_PRIZE_SPLITTER_PROGRAM_ID` or operator
 * is not configured yet.
 */
export async function syncSolanaMultiSplitterDaily(params: {
  topicType: string;
  topicKey: string;
  dailyBps: number;
  topShareholders: Array<{ walletAddress: string; shares: number }>;
  operator: Keypair | null;
}): Promise<{ txSig: string; splitterPda: string } | null> {
  const programIdStr = getSolanaSplitterProgramId();
  const signer = resolveSplitterOperator(params.operator);
  if (!programIdStr || !signer) return null;

  const validHolders = params.topShareholders.filter(
    (h) => h.shares > 0 && isValidSolanaAddress(h.walletAddress)
  );
  if (validHolders.length === 0) return null;

  const connection = createSolanaConnection("confirmed", 20_000);
  const programId = new PublicKey(programIdStr);
  const { configPda } = await ensureProtocolConfigInitialized(connection, programId, signer);
  const { usdcMint, topicHash, poolPda, reserveAuthority, reserveVault, splitterVault } =
    derivePoolPdas(programId, params.topicType, params.topicKey);

  // 1. Ensure pool PDA is initialized on-chain
  const poolAcct = await connection.getAccountInfo(poolPda);
  if (!poolAcct) {
    const initIx = buildInitializePoolInstruction({
      programId,
      owner: signer.publicKey,
      configPda,
      usdcMint,
      topicHash,
      dailyBps: params.dailyBps,
      poolPda,
      reserveAuthority,
      reserveVault,
      splitterVault,
    });
    await signer.send(connection, new Transaction().add(initIx), {
      computeUnitLimit: 100_000,
    });
  }

  // 2. Compute exact shareholder delta:
  //    - Zero out any previous-day active shareholders not in today's Top 30
  //    - Set today's Top-30 shareholders whose share weight changed
  const targetByWallet = new Map<string, bigint>();
  for (const h of validHolders) {
    targetByWallet.set(h.walletAddress, BigInt(h.shares));
  }

  // C-10: Never swallow getProgramAccounts errors — proceeding with an empty map would
  // leave yesterday's dropped commenters at shares=1 on-chain and dilute today's drip.
  const currentOnChain = await fetchActiveOnChainShareholders(
    connection,
    programId,
    poolPda
  );

  const updates: Array<{ walletAddress: string; shares: bigint }> = [];
  for (const [existingWallet] of currentOnChain.entries()) {
    if (!targetByWallet.has(existingWallet)) {
      updates.push({ walletAddress: existingWallet, shares: BigInt(0) });
    }
  }
  for (const [walletAddress, targetShares] of targetByWallet.entries()) {
    const cur = currentOnChain.get(walletAddress) ?? BigInt(0);
    if (cur !== targetShares) {
      updates.push({ walletAddress, shares: targetShares });
    }
  }

  // Apply share updates in chunks of 6 per transaction (tuned 700k CU / 1.4M max, H-V4-06)
  const CHUNK_SIZE = 6;
  for (let i = 0; i < updates.length; i += CHUNK_SIZE) {
    const slice = updates.slice(i, i + CHUNK_SIZE);
    const tx = new Transaction();
    for (const holder of slice) {
      const userPk = new PublicKey(holder.walletAddress);
      tx.add(
        buildSetUserSharesInstruction({
          programId,
          owner: signer.publicKey,
          poolPda,
          userPk,
          splitterVault,
          shares: holder.shares,
        })
      );
    }
    await signer.send(connection, tx, {
      computeUnitLimit: 700_000,
      maxComputeUnitLimit: MAX_SERVER_COMPUTE_UNIT_LIMIT,
    });
  }

  // 3. Trigger daily 1% drip from Reserve Vault -> Splitter Vault
  const dripIx = new TransactionInstruction({
    programId,
    keys: [
      { pubkey: signer.publicKey, isSigner: true, isWritable: false },
      { pubkey: poolPda, isSigner: false, isWritable: true },
      { pubkey: reserveAuthority, isSigner: false, isWritable: false },
      { pubkey: reserveVault, isSigner: false, isWritable: true },
      { pubkey: splitterVault, isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: anchorDiscriminator("drip_daily"),
  });
  const txSig = await signer.send(connection, new Transaction().add(dripIx), {
    computeUnitLimit: 100_000,
  });

  return { txSig, splitterPda: poolPda.toBase58() };
}

/**
 * Builds an unsigned Solana transaction containing `withdraw_usdc(0)` instructions across one or
 * more on-chain domain splitter vaults for a commenter to self-claim trustlessly via Phantom/Privy.
 */
export async function buildSolanaSplitterWithdrawTx(params: {
  userWalletAddress: string;
  pools: Array<{ topicType: string; topicKey: string }>;
}): Promise<{
  serializedTxBase64: string;
  claimablePools: Array<{ topicType: string; topicKey: string; splitterPda: string }>;
} | null> {
  const programIdStr = getSolanaSplitterProgramId();
  if (!programIdStr || !isValidSolanaAddress(params.userWalletAddress)) return null;

  const connection = createSolanaConnection("confirmed", 20_000);
  const programId = new PublicKey(programIdStr);
  const userPk = new PublicKey(params.userWalletAddress);
  const usdcMint = new PublicKey(SOLANA_USDC_MINT);
  // L-V4-11: allowOwnerOffCurve = true so multisig/PDA wallets (Squads, etc.) don't throw
  const userUsdcAta = getAssociatedTokenAddressSync(usdcMint, userPk, true);

  const tx = new Transaction();
  tx.add(
    createAssociatedTokenAccountIdempotentInstruction(userPk, userUsdcAta, userPk, usdcMint)
  );

  const claimablePools: Array<{ topicType: string; topicKey: string; splitterPda: string }> = [];
  const MAX_POOLS_PER_TX = 6;

  // C-10: Iterate all candidate pools, verify exact on-chain `available > 0n` via
  // `computeSplitterAvailableMicroUsdc`, and include up to 6 genuinely withdrawable pools
  // so already-claimed pools (whose 130B UserShareState persists) never revert InsufficientBalance.
  for (const p of params.pools) {
    if (claimablePools.length >= MAX_POOLS_PER_TX) break;
    const { poolPda, splitterVault } = derivePoolPdas(programId, p.topicType, p.topicKey);
    const [userSharePda] = PublicKey.findProgramAddressSync(
      [Buffer.from("user_share"), poolPda.toBuffer(), userPk.toBuffer()],
      programId
    );
    const [poolAcct, shareAcct, vaultAcct] = await connection.getMultipleAccountsInfo([
      poolPda,
      userSharePda,
      splitterVault,
    ]);
    if (!poolAcct || !shareAcct || !vaultAcct) continue;
    const decodedPool = decodePrizePoolState(poolAcct.data);
    const decodedShare = decodeUserShareState(shareAcct.data);
    const vaultBal = decodeSplTokenAccountAmount(vaultAcct.data);
    if (!decodedPool || !decodedShare || vaultBal === null) continue;
    const available = computeSplitterAvailableMicroUsdc(decodedPool, vaultBal, decodedShare);
    if (available <= BigInt(0)) continue;

    tx.add(
      new TransactionInstruction({
        programId,
        keys: [
          { pubkey: userPk, isSigner: true, isWritable: true },
          { pubkey: poolPda, isSigner: false, isWritable: true },
          { pubkey: userSharePda, isSigner: false, isWritable: true },
          { pubkey: splitterVault, isSigner: false, isWritable: true },
          { pubkey: userUsdcAta, isSigner: false, isWritable: true },
          { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
        ],
        data: Buffer.concat([anchorDiscriminator("withdraw_usdc"), encodeU64LE(BigInt(0))]),
      })
    );
    claimablePools.push({
      topicType: p.topicType,
      topicKey: p.topicKey,
      splitterPda: poolPda.toBase58(),
    });
  }

  if (claimablePools.length === 0) return null;

  // L-V4-02: prepend dynamic priority fees BEFORE fetching latest blockhash
  await prependPriorityFeeInstructions(tx, {
    rpcUrl: connection.rpcEndpoint,
    feePayer: userPk,
    computeUnitLimit: Math.min(400_000, 60_000 + claimablePools.length * 55_000),
  });

  const { blockhash } = await connection.getLatestBlockhash("confirmed");
  tx.feePayer = userPk;
  tx.recentBlockhash = blockhash;

  const serializedTxBase64 = tx
    .serialize({ requireAllSignatures: false, verifySignatures: false })
    .toString("base64");

  return { serializedTxBase64, claimablePools };
}

// ── On-Chain Reputation Snapshot Splitter Builders & Sync ────────────────────

export interface SnapshotWinnerProofArg {
  walletAddress: string;
  leafBytes: Uint8Array | string;
  leafIndex: number;
  merkleProof: ReadonlyArray<Uint8Array | string>;
}

function normalizeBytes32(input: Uint8Array | string, label: string): Buffer {
  const bytes = typeof input === "string" ? hexToBytes(input, 32) : input;
  if (bytes.length !== 32) {
    throw new Error(`Expected 32-byte ${label}, got ${bytes.length}`);
  }
  return Buffer.from(bytes);
}

function normalizeLeaf77(input: Uint8Array | string): Buffer {
  const bytes =
    typeof input === "string" ? hexToBytes(input, REPUTATION_LEAF_V1_LEN) : input;
  if (bytes.length !== REPUTATION_LEAF_V1_LEN) {
    throw new Error(
      `Expected ${REPUTATION_LEAF_V1_LEN}-byte REPUTATION_LEAF_V1 leaf, got ${bytes.length}`
    );
  }
  return Buffer.from(bytes);
}

function assertValidEpoch(epochYyyymmdd: number): void {
  if (!isValidEpochYyyymmdd(epochYyyymmdd)) {
    throw new Error(`Invalid Gregorian epochYyyymmdd: ${epochYyyymmdd}`);
  }
}

export function derivePoolGovernancePda(
  programId: PublicKey,
  poolPda: PublicKey
): PublicKey {
  const [pda] = PublicKey.findProgramAddressSync(
    [Buffer.from("pool_governance"), poolPda.toBuffer()],
    programId
  );
  return pda;
}

/**
 * Derives `PoolSnapshotState` PDA (`seeds = [b"snapshot_state", pool.key().as_ref()]`).
 */
export function deriveSnapshotStatePda(
  programId: PublicKey,
  poolPda: PublicKey
): PublicKey {
  const [pda] = PublicKey.findProgramAddressSync(
    [Buffer.from("snapshot_state"), poolPda.toBuffer()],
    programId
  );
  return pda;
}

/**
 * Derives `ReputationSnapshotEpoch` PDA
 * (`seeds = [b"rep_snapshot", pool.key().as_ref(), &epoch_yyyymmdd.to_le_bytes()]`).
 */
export function deriveReputationSnapshotEpochPda(
  programId: PublicKey,
  poolPda: PublicKey,
  epochYyyymmdd: number
): PublicKey {
  assertValidEpoch(epochYyyymmdd);
  const [pda] = PublicKey.findProgramAddressSync(
    [Buffer.from("rep_snapshot"), poolPda.toBuffer(), encodeU32LE(epochYyyymmdd)],
    programId
  );
  return pda;
}

function deriveUserSharePda(
  programId: PublicKey,
  poolPda: PublicKey,
  userPk: PublicKey
): PublicKey {
  const [pda] = PublicKey.findProgramAddressSync(
    [Buffer.from("user_share"), poolPda.toBuffer(), userPk.toBuffer()],
    programId
  );
  return pda;
}

/**
 * Builds `record_reputation_snapshot(epoch_yyyymmdd, reputation_root, manifest_cid_hash, leaf_count)`
 * on `usdc-prize-splitter`.
 */
export function buildRecordSplitterReputationSnapshotInstruction(params: {
  programId: PublicKey;
  authority: PublicKey;
  poolPda: PublicKey;
  snapshotStatePda?: PublicKey;
  governancePda?: PublicKey;
  snapshotEpochPda?: PublicKey;
  epochYyyymmdd: number;
  reputationRoot: Uint8Array | string;
  manifestCidHash: Uint8Array | string;
  leafCount: number;
}): TransactionInstruction {
  assertValidEpoch(params.epochYyyymmdd);
  if (
    !Number.isInteger(params.leafCount) ||
    params.leafCount <= 0 ||
    params.leafCount > 0xffffffff
  ) {
    throw new Error(`Invalid leafCount: ${params.leafCount}`);
  }

  const snapshotStatePda =
    params.snapshotStatePda ?? deriveSnapshotStatePda(params.programId, params.poolPda);
  const governancePda =
    params.governancePda ?? derivePoolGovernancePda(params.programId, params.poolPda);
  const snapshotEpochPda =
    params.snapshotEpochPda ??
    deriveReputationSnapshotEpochPda(
      params.programId,
      params.poolPda,
      params.epochYyyymmdd
    );

  const rootBuf = normalizeBytes32(params.reputationRoot, "reputationRoot");
  const cidHashBuf = normalizeBytes32(params.manifestCidHash, "manifestCidHash");

  const data = Buffer.concat([
    anchorDiscriminator("record_reputation_snapshot"),
    encodeU32LE(params.epochYyyymmdd),
    rootBuf,
    cidHashBuf,
    encodeU32LE(params.leafCount),
  ]);

  return new TransactionInstruction({
    programId: params.programId,
    keys: [
      { pubkey: params.authority, isSigner: true, isWritable: true },
      { pubkey: params.poolPda, isSigner: false, isWritable: false },
      { pubkey: snapshotStatePda, isSigner: false, isWritable: true },
      { pubkey: governancePda, isSigner: false, isWritable: false },
      { pubkey: snapshotEpochPda, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data,
  });
}

/**
 * Builds `clear_previous_snapshot_shares_chunk(prev_epoch_yyyymmdd, start_idx, count)`
 * with `remaining_accounts = [user_i, user_share_pda_i]` pairs.
 * When `authority` is supplied (V3 C-V4-05 authority-gated program), includes `authority` + `governance` accounts.
 */
export function buildClearPreviousSnapshotSharesChunkInstruction(params: {
  programId: PublicKey;
  authority?: PublicKey;
  governancePda?: PublicKey;
  poolPda: PublicKey;
  snapshotStatePda?: PublicKey;
  prevSnapshotEpochPda?: PublicKey;
  splitterVault: PublicKey;
  prevEpochYyyymmdd: number;
  startIdx: number;
  winnerWallets: PublicKey[];
}): TransactionInstruction {
  assertValidEpoch(params.prevEpochYyyymmdd);
  if (
    !Number.isInteger(params.startIdx) ||
    params.startIdx < 0 ||
    params.startIdx >= MAX_SNAPSHOT_WINNERS
  ) {
    throw new Error(`Invalid startIdx: ${params.startIdx}`);
  }
  const count = params.winnerWallets.length;
  if (count === 0 || params.startIdx + count > MAX_SNAPSHOT_WINNERS) {
    throw new Error(`Invalid clear chunk count: ${count}`);
  }

  const snapshotStatePda =
    params.snapshotStatePda ?? deriveSnapshotStatePda(params.programId, params.poolPda);
  const prevSnapshotEpochPda =
    params.prevSnapshotEpochPda ??
    deriveReputationSnapshotEpochPda(
      params.programId,
      params.poolPda,
      params.prevEpochYyyymmdd
    );

  const remainingKeys = params.winnerWallets.flatMap((userPk) => [
    { pubkey: userPk, isSigner: false, isWritable: false },
    {
      pubkey: deriveUserSharePda(params.programId, params.poolPda, userPk),
      isSigner: false,
      isWritable: true,
    },
  ]);

  const data = Buffer.concat([
    anchorDiscriminator("clear_previous_snapshot_shares_chunk"),
    encodeU32LE(params.prevEpochYyyymmdd),
    Buffer.from([params.startIdx & 0xff, count & 0xff]),
  ]);

  const fixedKeys = params.authority
    ? [
        { pubkey: params.authority, isSigner: true, isWritable: false },
        { pubkey: params.poolPda, isSigner: false, isWritable: true },
        {
          pubkey:
            params.governancePda ?? derivePoolGovernancePda(params.programId, params.poolPda),
          isSigner: false,
          isWritable: false,
        },
        { pubkey: snapshotStatePda, isSigner: false, isWritable: false },
        { pubkey: prevSnapshotEpochPda, isSigner: false, isWritable: true },
        { pubkey: params.splitterVault, isSigner: false, isWritable: false },
      ]
    : [
        { pubkey: params.poolPda, isSigner: false, isWritable: true },
        { pubkey: snapshotStatePda, isSigner: false, isWritable: false },
        { pubkey: prevSnapshotEpochPda, isSigner: false, isWritable: true },
        { pubkey: params.splitterVault, isSigner: false, isWritable: false },
      ];

  return new TransactionInstruction({
    programId: params.programId,
    keys: [...fixedKeys, ...remainingKeys],
    data,
  });
}

function encodeSnapshotWinnerProofBorsh(proof: SnapshotWinnerProofArg): Buffer {
  const leafBuf = normalizeLeaf77(proof.leafBytes);
  if (
    !Number.isInteger(proof.leafIndex) ||
    proof.leafIndex < 0 ||
    proof.leafIndex > 0xffffffff
  ) {
    throw new Error(`Invalid leafIndex: ${proof.leafIndex}`);
  }
  if (proof.merkleProof.length > MAX_SNAPSHOT_MERKLE_DEPTH) {
    throw new Error(
      `merkleProof depth ${proof.merkleProof.length} exceeds max ${MAX_SNAPSHOT_MERKLE_DEPTH}`
    );
  }
  const proofNodes = proof.merkleProof.map((node, i) =>
    normalizeBytes32(node, `merkleProof[${i}]`)
  );
  return Buffer.concat([
    leafBuf,
    encodeU32LE(proof.leafIndex),
    encodeU32LE(proofNodes.length),
    ...proofNodes,
  ]);
}

/**
 * Builds `apply_snapshot_winners_chunk(epoch_yyyymmdd, proofs)`
 * with `remaining_accounts = [user_i, user_share_pda_i]` pairs matching `proofs`.
 * Includes `governancePda` at index `[2]` when `governancePda` is supplied or `programV3` is enabled.
 */
export function buildApplySnapshotWinnersChunkInstruction(params: {
  programId: PublicKey;
  payer: PublicKey;
  poolPda: PublicKey;
  governancePda?: PublicKey;
  programV3?: boolean;
  snapshotStatePda?: PublicKey;
  snapshotEpochPda?: PublicKey;
  prevSnapshotEpochPda?: PublicKey;
  splitterVault: PublicKey;
  epochYyyymmdd: number;
  proofs: SnapshotWinnerProofArg[];
}): TransactionInstruction {
  assertValidEpoch(params.epochYyyymmdd);
  if (params.proofs.length === 0 || params.proofs.length > MAX_SNAPSHOT_WINNERS) {
    throw new Error(`Invalid snapshot winner proofs chunk size: ${params.proofs.length}`);
  }

  const snapshotStatePda =
    params.snapshotStatePda ?? deriveSnapshotStatePda(params.programId, params.poolPda);
  const snapshotEpochPda =
    params.snapshotEpochPda ??
    deriveReputationSnapshotEpochPda(
      params.programId,
      params.poolPda,
      params.epochYyyymmdd
    );
  const prevSnapshotEpochPda = params.prevSnapshotEpochPda ?? SystemProgram.programId;

  const encodedProofs = params.proofs.map(encodeSnapshotWinnerProofBorsh);
  const remainingKeys = params.proofs.flatMap((proof) => {
    const userPk = new PublicKey(proof.walletAddress);
    return [
      { pubkey: userPk, isSigner: false, isWritable: false },
      {
        pubkey: deriveUserSharePda(params.programId, params.poolPda, userPk),
        isSigner: false,
        isWritable: true,
      },
    ];
  });

  const data = Buffer.concat([
    anchorDiscriminator("apply_snapshot_winners_chunk"),
    encodeU32LE(params.epochYyyymmdd),
    encodeU32LE(encodedProofs.length),
    ...encodedProofs,
  ]);

  const includeGovernance = Boolean(params.governancePda || params.programV3);
  const fixedKeys = includeGovernance
    ? [
        { pubkey: params.payer, isSigner: true, isWritable: true },
        { pubkey: params.poolPda, isSigner: false, isWritable: true },
        {
          pubkey:
            params.governancePda ?? derivePoolGovernancePda(params.programId, params.poolPda),
          isSigner: false,
          isWritable: false,
        },
        { pubkey: snapshotStatePda, isSigner: false, isWritable: false },
        { pubkey: snapshotEpochPda, isSigner: false, isWritable: true },
        { pubkey: prevSnapshotEpochPda, isSigner: false, isWritable: false },
        { pubkey: params.splitterVault, isSigner: false, isWritable: false },
        { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      ]
    : [
        { pubkey: params.payer, isSigner: true, isWritable: true },
        { pubkey: params.poolPda, isSigner: false, isWritable: true },
        { pubkey: snapshotStatePda, isSigner: false, isWritable: false },
        { pubkey: snapshotEpochPda, isSigner: false, isWritable: true },
        { pubkey: prevSnapshotEpochPda, isSigner: false, isWritable: false },
        { pubkey: params.splitterVault, isSigner: false, isWritable: false },
        { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      ];

  return new TransactionInstruction({
    programId: params.programId,
    keys: [...fixedKeys, ...remainingKeys],
    data,
  });
}

/**
 * Builds `drip_daily_from_snapshot(epoch_yyyymmdd)` on `usdc-prize-splitter`.
 * When `authority` is supplied (V3 C-V4-05 authority-gated program), includes `authority` + `governance` accounts.
 */
export function buildDripDailyFromSnapshotInstruction(params: {
  programId: PublicKey;
  authority?: PublicKey;
  governancePda?: PublicKey;
  poolPda: PublicKey;
  snapshotStatePda?: PublicKey;
  snapshotEpochPda?: PublicKey;
  prevSnapshotEpochPda?: PublicKey;
  reserveAuthority: PublicKey;
  reserveVault: PublicKey;
  splitterVault: PublicKey;
  epochYyyymmdd: number;
}): TransactionInstruction {
  assertValidEpoch(params.epochYyyymmdd);
  const snapshotStatePda =
    params.snapshotStatePda ?? deriveSnapshotStatePda(params.programId, params.poolPda);
  const snapshotEpochPda =
    params.snapshotEpochPda ??
    deriveReputationSnapshotEpochPda(
      params.programId,
      params.poolPda,
      params.epochYyyymmdd
    );
  const prevSnapshotEpochPda = params.prevSnapshotEpochPda ?? SystemProgram.programId;

  const data = Buffer.concat([
    anchorDiscriminator("drip_daily_from_snapshot"),
    encodeU32LE(params.epochYyyymmdd),
  ]);

  const keys = params.authority
    ? [
        { pubkey: params.authority, isSigner: true, isWritable: false },
        { pubkey: params.poolPda, isSigner: false, isWritable: true },
        {
          pubkey:
            params.governancePda ?? derivePoolGovernancePda(params.programId, params.poolPda),
          isSigner: false,
          isWritable: false,
        },
        { pubkey: snapshotStatePda, isSigner: false, isWritable: false },
        { pubkey: snapshotEpochPda, isSigner: false, isWritable: true },
        { pubkey: prevSnapshotEpochPda, isSigner: false, isWritable: false },
        { pubkey: params.reserveAuthority, isSigner: false, isWritable: false },
        { pubkey: params.reserveVault, isSigner: false, isWritable: true },
        { pubkey: params.splitterVault, isSigner: false, isWritable: true },
        { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      ]
    : [
        { pubkey: params.poolPda, isSigner: false, isWritable: true },
        { pubkey: snapshotStatePda, isSigner: false, isWritable: false },
        { pubkey: snapshotEpochPda, isSigner: false, isWritable: true },
        { pubkey: prevSnapshotEpochPda, isSigner: false, isWritable: false },
        { pubkey: params.reserveAuthority, isSigner: false, isWritable: false },
        { pubkey: params.reserveVault, isSigner: false, isWritable: true },
        { pubkey: params.splitterVault, isSigner: false, isWritable: true },
        { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      ];

  return new TransactionInstruction({
    programId: params.programId,
    keys,
    data,
  });
}

type DecodedSnapshotEpochHeader = {
  prevEpochYyyymmdd: number;
  winnerCount: number;
  winners: PublicKey[];
  clearedMask: number;
  dripped: boolean;
};

function decodeSnapshotEpochAccount(data: Buffer): DecodedSnapshotEpochHeader | null {
  if (data.length < REPUTATION_SNAPSHOT_EPOCH_LEN) return null;
  const prevEpochYyyymmdd = data.readUInt32LE(REPUTATION_SNAPSHOT_PREV_EPOCH_OFFSET);
  const winnerCount = Math.min(
    MAX_SNAPSHOT_WINNERS,
    data.readUInt8(REPUTATION_SNAPSHOT_WINNER_COUNT_OFFSET)
  );
  const winners: PublicKey[] = [];
  for (let i = 0; i < winnerCount; i++) {
    const start = REPUTATION_SNAPSHOT_WINNERS_OFFSET + i * 32;
    winners.push(new PublicKey(data.subarray(start, start + 32)));
  }
  const clearedMask = data.readUInt32LE(REPUTATION_SNAPSHOT_CLEARED_MASK_OFFSET);
  const dripped = data.readUInt8(REPUTATION_SNAPSHOT_DRIPPED_OFFSET) === 1;
  return { prevEpochYyyymmdd, winnerCount, winners, clearedMask, dripped };
}

/**
 * Partition `SnapshotWinnerProofArg[]` into Solana MTU-safe batches (~<= 700B instruction data
 * so every transaction stays comfortably below Solana's 1,232-byte packet ceiling).
 */
function chunkSnapshotWinnerProofs(
  proofs: SnapshotWinnerProofArg[],
  maxChunkDataBytes = 680
): SnapshotWinnerProofArg[][] {
  const chunks: SnapshotWinnerProofArg[][] = [];
  let current: SnapshotWinnerProofArg[] = [];
  let currentBytes = 16; // discriminator (8) + epoch (4) + vec len (4)

  for (const proof of proofs) {
    const proofBytes = 77 + 4 + 4 + proof.merkleProof.length * 32 + 64; // data + ~2 acct metas
    if (current.length > 0 && currentBytes + proofBytes > maxChunkDataBytes) {
      chunks.push(current);
      current = [];
      currentBytes = 16;
    }
    current.push(proof);
    currentBytes += proofBytes;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

/**
 * Merkle-verified on-chain snapshot settlement for `usdc-prize-splitter` (Option 1):
 * Active ONLY when `process.env.SPLITTER_SNAPSHOT_MODE === "true"`.
 * 1. Records the epoch's `reputation_root` on-chain (`record_reputation_snapshot`).
 * 2. On first snapshot epoch (`prevEpochYyyymmdd === 0`), clears legacy active shareholders
 *    so zombie legacy shares cannot dilute today's snapshot drip (M-V4-23).
 *    On subsequent epochs, clears previous snapshot winners (`clear_previous_snapshot_shares_chunk`).
 * 3. Submits Merkle-verified winner leaves in MTU-safe chunks (`apply_snapshot_winners_chunk`).
 * 4. Calls `drip_daily_from_snapshot`.
 *
 * Returns distinct typed outcomes (`synced` | `already_dripped` | `not_supported`) and THROWS
 * on any failure after state mutation so `service.ts` never falls back to legacy sync unsafely (M-V4-23).
 */
export type SnapshotSplitterSyncResult =
  | {
      outcome: "synced";
      txSig: string;
      splitterPda: string;
      snapshotEpochPda: string;
      mode: "snapshot";
      alreadyDripped?: false;
    }
  | {
      outcome: "already_dripped";
      txSig: null;
      splitterPda: string;
      snapshotEpochPda: string;
      mode: "snapshot";
      alreadyDripped: true;
    }
  | {
      outcome: "not_supported";
      txSig: null;
      reason: string;
      mode: "snapshot";
      alreadyDripped?: false;
    };

function isInstructionNotSupportedError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return (
    msg.includes("instructionfallbacknotfound") ||
    msg.includes("fallback functions are not supported") ||
    msg.includes("custom program error: 0x65") ||
    msg.includes("error number: 101")
  );
}

export async function syncSolanaMultiSplitterFromSnapshot(params: {
  topicType: string;
  topicKey: string;
  dailyBps: number;
  epochYyyymmdd: number;
  reputationRoot: string;
  manifestCidHash: string;
  leafCount: number;
  winnerProofs: SnapshotWinnerProofArg[];
  operator: Keypair | null;
}): Promise<SnapshotSplitterSyncResult> {
  if (process.env.SPLITTER_SNAPSHOT_MODE !== "true") {
    return {
      outcome: "not_supported",
      txSig: null,
      reason: "snapshot_mode_disabled",
      mode: "snapshot",
    };
  }
  const programIdStr = getSolanaSplitterProgramId();
  const signer = resolveSplitterOperator(params.operator);
  if (!programIdStr || !signer) {
    return {
      outcome: "not_supported",
      txSig: null,
      reason: "splitter_unconfigured",
      mode: "snapshot",
    };
  }

  const validProofs = params.winnerProofs
    .filter((p) => isValidSolanaAddress(p.walletAddress))
    .slice(0, MAX_SNAPSHOT_WINNERS);
  if (validProofs.length === 0) {
    return {
      outcome: "not_supported",
      txSig: null,
      reason: "no_valid_winner_proofs",
      mode: "snapshot",
    };
  }

  const useV3 = process.env.SPLITTER_PROGRAM_V3 === "true";
  const connection = createSolanaConnection("confirmed", 20_000);
  const programId = new PublicKey(programIdStr);
  const { configPda } = await ensureProtocolConfigInitialized(
    connection,
    programId,
    signer
  );
  const { usdcMint, topicHash, poolPda, reserveAuthority, reserveVault, splitterVault } =
    derivePoolPdas(programId, params.topicType, params.topicKey);

  // 1. Ensure pool PDA exists on-chain
  const poolAcct = await connection.getAccountInfo(poolPda);
  if (!poolAcct) {
    const initIx = buildInitializePoolInstruction({
      programId,
      owner: signer.publicKey,
      configPda,
      usdcMint,
      topicHash,
      dailyBps: params.dailyBps,
      poolPda,
      reserveAuthority,
      reserveVault,
      splitterVault,
    });
    await signer.send(connection, new Transaction().add(initIx), {
      computeUnitLimit: 100_000,
    });
  }

  const snapshotStatePda = deriveSnapshotStatePda(programId, poolPda);
  const governancePda = derivePoolGovernancePda(programId, poolPda);
  const snapshotEpochPda = deriveReputationSnapshotEpochPda(
    programId,
    poolPda,
    params.epochYyyymmdd
  );

  // 2. Record snapshot root on-chain if not yet recorded for this epoch
  let snapshotAcct = await connection.getAccountInfo(snapshotEpochPda);
  if (!snapshotAcct) {
    const stateAcct = await connection.getAccountInfo(snapshotStatePda);
    if (stateAcct && stateAcct.data.length >= POOL_SNAPSHOT_STATE_LEN) {
      const lastEpoch = stateAcct.data.readUInt32LE(
        POOL_SNAPSHOT_STATE_LAST_EPOCH_OFFSET
      );
      if (lastEpoch >= params.epochYyyymmdd) {
        console.warn(
          `[multisplitter-sync] on-chain last_snapshot_epoch (${lastEpoch}) >= requested (${params.epochYyyymmdd}); skipping duplicate drip`
        );
        return {
          outcome: "already_dripped",
          txSig: null,
          splitterPda: poolPda.toBase58(),
          snapshotEpochPda: snapshotEpochPda.toBase58(),
          mode: "snapshot",
          alreadyDripped: true,
        };
      }
    }

    const recordIx = buildRecordSplitterReputationSnapshotInstruction({
      programId,
      authority: signer.publicKey,
      poolPda,
      snapshotStatePda,
      governancePda,
      snapshotEpochPda,
      epochYyyymmdd: params.epochYyyymmdd,
      reputationRoot: params.reputationRoot,
      manifestCidHash: params.manifestCidHash,
      leafCount: params.leafCount,
    });
    try {
      await signer.send(connection, new Transaction().add(recordIx), {
        computeUnitLimit: 150_000,
      });
    } catch (err) {
      // Only treat explicit InstructionFallbackNotFound (before any snapshot state exists) as not_supported
      if (isInstructionNotSupportedError(err)) {
        console.warn(
          "[multisplitter-sync] deployed splitter program does not support snapshot instructions yet; falling back to legacy sync"
        );
        return {
          outcome: "not_supported",
          txSig: null,
          reason: "program_not_upgraded",
          mode: "snapshot",
        };
      }
      throw new Error(
        `Snapshot record_reputation_snapshot failed: ${redactRpcError(err)}`
      );
    }
    snapshotAcct = await connection.getAccountInfo(snapshotEpochPda);
  }

  const decodedEpoch = snapshotAcct
    ? decodeSnapshotEpochAccount(snapshotAcct.data)
    : null;
  if (!decodedEpoch) {
    throw new Error(
      `Snapshot epoch account ${snapshotEpochPda.toBase58()} could not be decoded after recording`
    );
  }
  if (decodedEpoch.dripped) {
    return {
      outcome: "already_dripped",
      txSig: null,
      splitterPda: poolPda.toBase58(),
      snapshotEpochPda: snapshotEpochPda.toBase58(),
      mode: "snapshot",
      alreadyDripped: true,
    };
  }

  // 3. Clear previous shareholders before applying today's snapshot winners
  let prevSnapshotEpochPda = SystemProgram.programId;
  if (decodedEpoch.prevEpochYyyymmdd === 0) {
    // M-V4-23: On the very first snapshot epoch, clear any legacy active shareholders
    // from prior non-snapshot epochs so zombie shares never dilute today's drip.
    const currentOnChain = await fetchActiveOnChainShareholders(
      connection,
      programId,
      poolPda
    );
    const todayWinnerSet = new Set(validProofs.map((p) => p.walletAddress));
    const legacyToClear: string[] = [];
    for (const [wallet] of currentOnChain.entries()) {
      if (!todayWinnerSet.has(wallet)) {
        legacyToClear.push(wallet);
      }
    }
    const LEGACY_CLEAR_CHUNK = 6;
    for (let i = 0; i < legacyToClear.length; i += LEGACY_CLEAR_CHUNK) {
      const slice = legacyToClear.slice(i, i + LEGACY_CLEAR_CHUNK);
      const tx = new Transaction();
      for (const wallet of slice) {
        tx.add(
          buildSetUserSharesInstruction({
            programId,
            owner: signer.publicKey,
            poolPda,
            userPk: new PublicKey(wallet),
            splitterVault,
            shares: BigInt(0),
            programV3: useV3,
          })
        );
      }
      await signer.send(connection, tx, {
        computeUnitLimit: 700_000,
        maxComputeUnitLimit: MAX_SERVER_COMPUTE_UNIT_LIMIT,
      });
    }
  } else {
    prevSnapshotEpochPda = deriveReputationSnapshotEpochPda(
      programId,
      poolPda,
      decodedEpoch.prevEpochYyyymmdd
    );
    const prevAcct = await connection.getAccountInfo(prevSnapshotEpochPda);
    const prevDecoded = prevAcct ? decodeSnapshotEpochAccount(prevAcct.data) : null;
    if (prevDecoded && prevDecoded.winnerCount > 0) {
      const CLEAR_CHUNK = 6;
      let idx = 0;
      while (idx < prevDecoded.winnerCount) {
        // Skip already-cleared slots
        if ((prevDecoded.clearedMask & (1 << idx)) !== 0) {
          idx++;
          continue;
        }
        const startIdx = idx;
        const chunkWallets: PublicKey[] = [];
        while (
          idx < prevDecoded.winnerCount &&
          chunkWallets.length < CLEAR_CHUNK &&
          (prevDecoded.clearedMask & (1 << idx)) === 0
        ) {
          chunkWallets.push(prevDecoded.winners[idx]);
          idx++;
        }
        if (chunkWallets.length > 0) {
          const clearIx = buildClearPreviousSnapshotSharesChunkInstruction({
            programId,
            ...(useV3 ? { authority: signer.publicKey, governancePda } : {}),
            poolPda,
            snapshotStatePda,
            prevSnapshotEpochPda,
            splitterVault,
            prevEpochYyyymmdd: decodedEpoch.prevEpochYyyymmdd,
            startIdx,
            winnerWallets: chunkWallets,
          });
          await signer.send(connection, new Transaction().add(clearIx), {
            computeUnitLimit: 400_000,
          });
        }
      }
    }
  }

  // 4. Apply Merkle-verified winners in MTU-safe chunks (skipping any already recorded on-chain)
  const existingWinnerSet = new Set(decodedEpoch.winners.map((pk) => pk.toBase58()));
  const remainingProofs = validProofs.filter(
    (p) => !existingWinnerSet.has(p.walletAddress)
  );
  const chunks = chunkSnapshotWinnerProofs(remainingProofs);
  for (const chunk of chunks) {
    const applyIx = buildApplySnapshotWinnersChunkInstruction({
      programId,
      payer: signer.publicKey,
      poolPda,
      ...(useV3 ? { governancePda, programV3: true } : {}),
      snapshotStatePda,
      snapshotEpochPda,
      prevSnapshotEpochPda,
      splitterVault,
      epochYyyymmdd: params.epochYyyymmdd,
      proofs: chunk,
    });
    await signer.send(connection, new Transaction().add(applyIx), {
      computeUnitLimit: 700_000,
      maxComputeUnitLimit: MAX_SERVER_COMPUTE_UNIT_LIMIT,
    });
  }

  // 5. Drip daily 1% from Reserve Vault -> Splitter Vault using snapshot state
  const dripIx = buildDripDailyFromSnapshotInstruction({
    programId,
    ...(useV3 ? { authority: signer.publicKey, governancePda } : {}),
    poolPda,
    snapshotStatePda,
    snapshotEpochPda,
    prevSnapshotEpochPda,
    reserveAuthority,
    reserveVault,
    splitterVault,
    epochYyyymmdd: params.epochYyyymmdd,
  });
  const txSig = await signer.send(connection, new Transaction().add(dripIx), {
    computeUnitLimit: 150_000,
  });

  return {
    outcome: "synced",
    txSig,
    splitterPda: poolPda.toBase58(),
    snapshotEpochPda: snapshotEpochPda.toBase58(),
    mode: "snapshot",
  };
}
