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
  getPrivySolanaServerWallet,
  signAndSendSolanaTxViaPrivy,
} from "@/lib/privy-server-wallets";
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

type SplitterOperator = {
  publicKey: PublicKey;
  send: (connection: Connection, tx: Transaction) => Promise<string>;
};

/**
 * Resolves the Solana Multi-Splitter operator signer:
 * 1. Prefers the Privy Solana Server Wallet (`PRIVY_SOLANA_PRIZE_WALLET_ID`), so the
 *    server wallet acts directly as the splitter authority with zero raw private keys.
 * 2. Falls back to raw `Keypair` if provided and Privy Server Wallet is not configured yet.
 */
function resolveSplitterOperator(fallbackKeypair: Keypair | null): SplitterOperator | null {
  const privyWallet = getPrivySolanaServerWallet();
  if (privyWallet) {
    return {
      publicKey: new PublicKey(privyWallet.address),
      send: (connection, tx) => signAndSendSolanaTxViaPrivy(tx, connection),
    };
  }
  if (fallbackKeypair) {
    return {
      publicKey: fallbackKeypair.publicKey,
      send: (connection, tx) =>
        sendAndConfirmTransaction(connection, tx, [fallbackKeypair], {
          commitment: "confirmed",
        }),
    };
  }
  return null;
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

  const connection = new Connection(getSolanaRpcUrl(), "confirmed");
  const programId = new PublicKey(programIdStr);
  const usdcMint = new PublicKey(SOLANA_USDC_MINT);
  const topicHash = computeTopicHash(params.topicType, params.topicKey);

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
      { pubkey: signer.publicKey, isSigner: true, isWritable: true },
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
  const txSig = await signer.send(connection, initTx);

  return {
    splitterPda: poolPda.toBase58(),
    reserveAuthorityPda: reserveAuthority.toBase58(),
    reserveVaultAta: reserveVault.toBase58(),
    splitterVaultAta: splitterVault.toBase58(),
    txSig,
  };
}

/**
 * Syncs Top-30 commenter share weights to the deployed Solana USDC Multi-Splitter
 * program (`contracts/multisplitter/solana`) using the Privy Solana Server Wallet
 * and triggers `drip_daily` (1% from Reserve Vault ATA -> Splitter Vault ATA).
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

  const connection = new Connection(getSolanaRpcUrl(), "confirmed");
  const programId = new PublicKey(programIdStr);
  const usdcMint = new PublicKey(SOLANA_USDC_MINT);
  const topicHash = computeTopicHash(params.topicType, params.topicKey);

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
        { pubkey: signer.publicKey, isSigner: true, isWritable: true },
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
    await signer.send(connection, initTx);
  }

  // 2. Batch update Top-30 commenter share weights (8 per tx)
  const CHUNK_SIZE = 8;
  for (let i = 0; i < validHolders.length; i += CHUNK_SIZE) {
    const slice = validHolders.slice(i, i + CHUNK_SIZE);
    const tx = new Transaction();
    for (const holder of slice) {
      const userPk = new PublicKey(holder.walletAddress);
      const [userSharePda] = PublicKey.findProgramAddressSync(
        [Buffer.from("user_share"), poolPda.toBuffer(), userPk.toBuffer()],
        programId
      );
      tx.add(
        new TransactionInstruction({
          programId,
          keys: [
            { pubkey: signer.publicKey, isSigner: true, isWritable: true },
            { pubkey: poolPda, isSigner: false, isWritable: true },
            { pubkey: userPk, isSigner: false, isWritable: false },
            { pubkey: userSharePda, isSigner: false, isWritable: true },
            { pubkey: splitterVault, isSigner: false, isWritable: false },
            { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
          ],
          data: Buffer.concat([
            anchorDiscriminator("set_user_shares"),
            encodeU64LE(BigInt(holder.shares)),
          ]),
        })
      );
    }
    await signer.send(connection, tx);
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
  const dripTx = new Transaction().add(dripIx);
  const txSig = await signer.send(connection, dripTx);

  return { txSig, splitterPda: poolPda.toBase58() };
}
