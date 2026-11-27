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
  createAssociatedTokenAccountIdempotentInstruction,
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

/** Exact on-chain byte length of `UserShareState` in `contracts/multisplitter/solana/programs/usdc-prize-splitter/src/lib.rs`. */
const USER_SHARE_STATE_LEN = 8 + 1 + 32 + 32 + 8 + 16 + 16 + 16 + 1; // 130 bytes
const USER_SHARE_POOL_OFFSET = 9;
const USER_SHARE_USER_OFFSET = 41;
const USER_SHARE_SHARES_OFFSET = 73;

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
 *    server wallet acts directly as the splitter admin/operator with zero raw private keys.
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
  const txSig = await signer.send(connection, new Transaction().add(ix));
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

  const connection = new Connection(getSolanaRpcUrl(), "confirmed");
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
  const txSig = await signer.send(connection, new Transaction().add(initIx));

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

  const connection = new Connection(getSolanaRpcUrl(), "confirmed");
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

  const txSig = await signer.send(connection, tx);
  return {
    txSig,
    splitterPda: poolPda.toBase58(),
    reserveAuthorityPda: reserveAuthority.toBase58(),
    reserveVaultAta: reserveVault.toBase58(),
    splitterVaultAta: splitterVault.toBase58(),
  };
}

/**
 * Queries on-chain `UserShareState` accounts for a given pool PDA to discover every wallet
 * currently holding active shares (`shares > 0`), so dropped commenters from previous days
 * are cleanly reset to `shares = 0` before calling `drip_daily`.
 */
async function fetchActiveOnChainShareholders(
  connection: Connection,
  programId: PublicKey,
  poolPda: PublicKey
): Promise<Map<string, bigint>> {
  const active = new Map<string, bigint>();
  const accounts = await connection.getProgramAccounts(programId, {
    filters: [
      { dataSize: USER_SHARE_STATE_LEN },
      { memcmp: { offset: USER_SHARE_POOL_OFFSET, bytes: poolPda.toBase58() } },
    ],
  });

  for (const acct of accounts) {
    const data = acct.account.data;
    if (data.length < USER_SHARE_STATE_LEN) continue;
    const initialized = data[8] === 1;
    if (!initialized) continue;
    const userPk = new PublicKey(
      data.subarray(USER_SHARE_USER_OFFSET, USER_SHARE_USER_OFFSET + 32)
    ).toBase58();
    const shares = data.readBigUInt64LE(USER_SHARE_SHARES_OFFSET);
    if (shares > BigInt(0)) {
      active.set(userPk, shares);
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

  const connection = new Connection(getSolanaRpcUrl(), "confirmed");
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
    await signer.send(connection, new Transaction().add(initIx));
  }

  // 2. Compute exact shareholder delta:
  //    - Zero out any previous-day active shareholders not in today's Top 30
  //    - Set today's Top-30 shareholders whose share weight changed
  const targetByWallet = new Map<string, bigint>();
  for (const h of validHolders) {
    targetByWallet.set(h.walletAddress, BigInt(h.shares));
  }

  const currentOnChain = await fetchActiveOnChainShareholders(
    connection,
    programId,
    poolPda
  ).catch(() => new Map<string, bigint>());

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

  // Apply share updates in chunks of 6 per transaction
  const CHUNK_SIZE = 6;
  for (let i = 0; i < updates.length; i += CHUNK_SIZE) {
    const slice = updates.slice(i, i + CHUNK_SIZE);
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
            encodeU64LE(holder.shares),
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
  const txSig = await signer.send(connection, new Transaction().add(dripIx));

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

  const connection = new Connection(getSolanaRpcUrl(), "confirmed");
  const programId = new PublicKey(programIdStr);
  const userPk = new PublicKey(params.userWalletAddress);
  const usdcMint = new PublicKey(SOLANA_USDC_MINT);
  const userUsdcAta = getAssociatedTokenAddressSync(usdcMint, userPk, false);

  const tx = new Transaction();
  tx.add(
    createAssociatedTokenAccountIdempotentInstruction(userPk, userUsdcAta, userPk, usdcMint)
  );

  const claimablePools: Array<{ topicType: string; topicKey: string; splitterPda: string }> = [];

  for (const p of params.pools.slice(0, 6)) {
    const { poolPda, splitterVault } = derivePoolPdas(programId, p.topicType, p.topicKey);
    const [userSharePda] = PublicKey.findProgramAddressSync(
      [Buffer.from("user_share"), poolPda.toBuffer(), userPk.toBuffer()],
      programId
    );
    const shareAcct = await connection.getAccountInfo(userSharePda);
    if (!shareAcct || shareAcct.data.length < USER_SHARE_STATE_LEN) continue;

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

  const { blockhash } = await connection.getLatestBlockhash("confirmed");
  tx.feePayer = userPk;
  tx.recentBlockhash = blockhash;

  const serializedTxBase64 = tx
    .serialize({ requireAllSignatures: false, verifySignatures: false })
    .toString("base64");

  return { serializedTxBase64, claimablePools };
}
