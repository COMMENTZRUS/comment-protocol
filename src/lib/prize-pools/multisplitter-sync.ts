import crypto from "node:crypto";
import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { getSolanaRpcUrl } from "@/lib/solana-json-rpc";
import {
  computeTopicHash,
  getSolanaSplitterProgramId,
  isValidSolanaAddress,
  SOLANA_USDC_MINT,
} from "./config";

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

function buildSetUserSharesIx(params: {
  programId: PublicKey;
  operatorPubkey: PublicKey;
  poolPda: PublicKey;
  splitterVault: PublicKey;
  userPubkey: PublicKey;
  shares: number;
}): TransactionInstruction {
  const [userSharePda] = PublicKey.findProgramAddressSync(
    [Buffer.from("user_share"), params.poolPda.toBuffer(), params.userPubkey.toBuffer()],
    params.programId
  );
  return new TransactionInstruction({
    programId: params.programId,
    keys: [
      { pubkey: params.operatorPubkey, isSigner: true, isWritable: true },
      { pubkey: params.poolPda, isSigner: false, isWritable: true },
      { pubkey: params.userPubkey, isSigner: false, isWritable: false },
      { pubkey: userSharePda, isSigner: false, isWritable: true },
      { pubkey: params.splitterVault, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: Buffer.concat([
      anchorDiscriminator("set_user_shares"),
      encodeU64LE(BigInt(params.shares)),
    ]),
  });
}

async function sendAndVerifyChunk(
  connection: Connection,
  tx: Transaction,
  operator: Keypair,
  label: string
): Promise<string> {
  const sig = await sendAndConfirmTransaction(connection, tx, [operator], {
    commitment: "confirmed",
  });
  if (!sig) {
    throw new Error(`Solana multisplitter ${label} returned an empty signature.`);
  }
  const statusRes = await connection.getSignatureStatus(sig);
  if (statusRes?.value?.err != null) {
    throw new Error(`Solana multisplitter ${label} failed on-chain (sig=${sig}).`);
  }
  return sig;
}

/**
 * Deploys / initializes an on-chain Solana USDC Multi-Splitter PDA (`initialize_pool`)
 * for a newly created domain or discussion topic.
 * Idempotent: if the PDA already exists on-chain, returns its addresses with `txSig: null`.
 * Returns `null` cleanly if `SOLANA_PRIZE_SPLITTER_PROGRAM_ID` or operator key is unset.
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
  if (!programIdStr || !params.operator) return null;

  const connection = new Connection(getSolanaRpcUrl(), "confirmed");
  const programId = new PublicKey(programIdStr);
  const usdcMint = new PublicKey(SOLANA_USDC_MINT);
  const topicHash = computeTopicHash(params.topicType, params.topicKey);

  const [configPda] = PublicKey.findProgramAddressSync(
    [Buffer.from("protocol_config")],
    programId
  );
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

  const initIx = new TransactionInstruction({
    programId,
    keys: [
      { pubkey: params.operator.publicKey, isSigner: true, isWritable: true },
      { pubkey: configPda, isSigner: false, isWritable: false },
      { pubkey: usdcMint, isSigner: false, isWritable: false },
      { pubkey: poolPda, isSigner: false, isWritable: true },
      { pubkey: reserveAuthority, isSigner: false, isWritable: false },
      { pubkey: reserveVault, isSigner: false, isWritable: true },
      { pubkey: splitterVault, isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: ASSOCIATED_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: Buffer.concat([
      anchorDiscriminator("initialize_pool"),
      topicHash,
      encodeU16LE(params.dailyBps),
    ]),
  });
  const initTx = new Transaction().add(initIx);
  const txSig = await sendAndVerifyChunk(connection, initTx, params.operator, "initialize_pool");

  return {
    splitterPda: poolPda.toBase58(),
    reserveAuthorityPda: reserveAuthority.toBase58(),
    reserveVaultAta: reserveVault.toBase58(),
    splitterVaultAta: splitterVault.toBase58(),
    txSig,
  };
}

/**
 * Syncs Top-30 Solana-rail commenter share weights to the deployed Solana USDC Multi-Splitter
 * program (`contracts/multisplitter/solana`):
 * 1. Ensures pool PDA is initialized on-chain.
 * 2. Zeroes out (`set_user_shares(wallet, 0)`) any wallets from `previousShareholders` that
 *    dropped out of Top-30 BEFORE setting new Top-30 shares and BEFORE calling `drip_daily`.
 * 3. Sets `set_user_shares(wallet, shares)` for the new Top-30 Solana-rail commenters.
 * 4. Calls `drip_daily` (1% from Reserve Vault ATA -> Splitter Vault ATA).
 *
 * Throws on any RPC / on-chain confirmation failure (fail-closed; never swallows sync errors).
 * Returns `null` cleanly ONLY when splitter program ID or operator key is not configured or there are no Solana shareholders.
 */
export async function syncSolanaMultiSplitterDaily(params: {
  topicType: string;
  topicKey: string;
  dailyBps: number;
  topShareholders: Array<{ walletAddress: string; shares: number }>;
  previousShareholders?: string[];
  operator: Keypair | null;
}): Promise<{ txSig: string; splitterPda: string; syncedWallets: string[]; zeroedWallets: string[] } | null> {
  const programIdStr = getSolanaSplitterProgramId();
  if (!programIdStr || !params.operator) return null;

  // Deduplicate and strictly validate new Top-30 Solana shareholders
  const holderMap = new Map<string, number>();
  for (const h of params.topShareholders) {
    const addr = h.walletAddress.trim();
    if (h.shares > 0 && Number.isInteger(h.shares) && isValidSolanaAddress(addr)) {
      holderMap.set(addr, Math.max(holderMap.get(addr) ?? 0, h.shares));
    }
  }
  const validHolders = [...holderMap.entries()].map(([walletAddress, shares]) => ({
    walletAddress,
    shares,
  }));
  if (validHolders.length === 0) return null;

  // Identify wallets from the previous epoch that dropped out of Top-30 and must be zeroed
  const droppedSet = new Set<string>();
  for (const prev of params.previousShareholders ?? []) {
    const addr = prev.trim();
    if (isValidSolanaAddress(addr) && !holderMap.has(addr)) {
      droppedSet.add(addr);
    }
  }
  const droppedWallets = [...droppedSet];

  const connection = new Connection(getSolanaRpcUrl(), "confirmed");
  const programId = new PublicKey(programIdStr);
  const usdcMint = new PublicKey(SOLANA_USDC_MINT);
  const topicHash = computeTopicHash(params.topicType, params.topicKey);

  const [configPda] = PublicKey.findProgramAddressSync(
    [Buffer.from("protocol_config")],
    programId
  );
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

  // 1. Ensure pool PDA is initialized on-chain
  const poolAcct = await connection.getAccountInfo(poolPda);
  if (!poolAcct) {
    const initIx = new TransactionInstruction({
      programId,
      keys: [
        { pubkey: params.operator.publicKey, isSigner: true, isWritable: true },
        { pubkey: configPda, isSigner: false, isWritable: false },
        { pubkey: usdcMint, isSigner: false, isWritable: false },
        { pubkey: poolPda, isSigner: false, isWritable: true },
        { pubkey: reserveAuthority, isSigner: false, isWritable: false },
        { pubkey: reserveVault, isSigner: false, isWritable: true },
        { pubkey: splitterVault, isSigner: false, isWritable: true },
        { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
        { pubkey: ASSOCIATED_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
        { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      ],
      data: Buffer.concat([
        anchorDiscriminator("initialize_pool"),
        topicHash,
        encodeU16LE(params.dailyBps),
      ]),
    });
    const initTx = new Transaction().add(initIx);
    await sendAndVerifyChunk(connection, initTx, params.operator, "initialize_pool");
  }

  const CHUNK_SIZE = 8;

  // 2a. Zero out dropped Top-30 shareholders FIRST so they stop accruing before drip_daily
  for (let i = 0; i < droppedWallets.length; i += CHUNK_SIZE) {
    const slice = droppedWallets.slice(i, i + CHUNK_SIZE);
    const tx = new Transaction();
    for (const droppedWallet of slice) {
      tx.add(
        buildSetUserSharesIx({
          programId,
          operatorPubkey: params.operator.publicKey,
          poolPda,
          splitterVault,
          userPubkey: new PublicKey(droppedWallet),
          shares: 0,
        })
      );
    }
    await sendAndVerifyChunk(
      connection,
      tx,
      params.operator,
      `zero_dropped_shares[${i}..${i + slice.length - 1}]`
    );
  }

  // 2b. Batch update new Top-30 Solana commenter share weights
  for (let i = 0; i < validHolders.length; i += CHUNK_SIZE) {
    const slice = validHolders.slice(i, i + CHUNK_SIZE);
    const tx = new Transaction();
    for (const holder of slice) {
      tx.add(
        buildSetUserSharesIx({
          programId,
          operatorPubkey: params.operator.publicKey,
          poolPda,
          splitterVault,
          userPubkey: new PublicKey(holder.walletAddress),
          shares: holder.shares,
        })
      );
    }
    await sendAndVerifyChunk(
      connection,
      tx,
      params.operator,
      `set_user_shares[${i}..${i + slice.length - 1}]`
    );
  }

  // 3. Trigger daily 1% drip from Reserve Vault -> Splitter Vault
  const dripIx = new TransactionInstruction({
    programId,
    keys: [
      { pubkey: params.operator.publicKey, isSigner: true, isWritable: false },
      { pubkey: poolPda, isSigner: false, isWritable: true },
      { pubkey: reserveAuthority, isSigner: false, isWritable: false },
      { pubkey: reserveVault, isSigner: false, isWritable: true },
      { pubkey: splitterVault, isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: anchorDiscriminator("drip_daily"),
  });
  const dripTx = new Transaction().add(dripIx);
  const txSig = await sendAndVerifyChunk(connection, dripTx, params.operator, "drip_daily");

  return {
    txSig,
    splitterPda: poolPda.toBase58(),
    syncedWallets: validHolders.map((h) => h.walletAddress),
    zeroedWallets: droppedWallets,
  };
}
