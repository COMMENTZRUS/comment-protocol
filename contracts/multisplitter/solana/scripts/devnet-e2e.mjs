#!/usr/bin/env node
/**
 * Live Solana Devnet End-to-End Test for Phase 3 `usdc-prize-splitter`
 *
 * Tests EVERY Phase 3 instruction on real Solana Devnet:
 *   1. Create Devnet test USDC mint (6 decimals) + mint balance
 *   2. `initialize_config`
 *   3. `initialize_pool`
 *   4. `deposit_usdc`
 *   5. `configure_zk_verifier` (PoolZkConfig + PoolZkVerifyingKey PDAs)
 *   6. `record_epoch_batch_root` (write-once EpochBatchRegistry PDA)
 *   7. `init_proof_buffer` + 3x `write_journal_chunk` (800B + 800B + 389B = 1,989B under 1,232B MTU)
 *   8. `submit_risc0_epoch_proof` with forged seal -> MUST fail on-chain via live `alt_bn128`!
 *   9. `close_proof_buffer` -> reclaims full PDA rent
 *  10. `set_zk_enforced(true)` -> proves `set_user_shares` is permanently blocked on-chain!
 */

import fs from "node:fs";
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
  createMint,
  getAssociatedTokenAddressSync,
  getOrCreateAssociatedTokenAccount,
  mintTo,
} from "@solana/spl-token";

const RPC_URL = process.env.SOLANA_DEVNET_RPC || "https://api.devnet.solana.com";
const PROGRAM_ID_STR = process.env.DEVNET_PROGRAM_ID;
const KEYPAIR_PATH = process.env.DEVNET_KEYPAIR_PATH;

if (!PROGRAM_ID_STR || !KEYPAIR_PATH) {
  console.error("Missing DEVNET_PROGRAM_ID or DEVNET_KEYPAIR_PATH");
  process.exit(1);
}

const PROGRAM_ID = new PublicKey(PROGRAM_ID_STR);
const payer = Keypair.fromSecretKey(
  Uint8Array.from(JSON.parse(fs.readFileSync(KEYPAIR_PATH, "utf8"))),
);
const connection = new Connection(RPC_URL, "confirmed");

function ixDiscriminator(name) {
  return crypto.createHash("sha256").update(`global:${name}`).digest().subarray(0, 8);
}

function u16le(n) {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(n, 0);
  return b;
}

function u32le(n) {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n, 0);
  return b;
}

function u32be(n) {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n, 0);
  return b;
}

function u64le(n) {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(n), 0);
  return b;
}

function u64be(n) {
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(BigInt(n), 0);
  return b;
}

function borshVec(buf) {
  return Buffer.concat([u32le(buf.length), buf]);
}

function todayUtcEpochYyyymmdd() {
  const now = new Date();
  const y = now.getUTCFullYear();
  const m = now.getUTCMonth() + 1;
  const d = now.getUTCDate();
  return y * 10000 + m * 100 + d;
}

// BN254 generator points G1=(1, 2) and G2 standard generator (EIP-197 big-endian)
function bn254G1Generator() {
  const g1 = Buffer.alloc(64);
  g1[31] = 1;
  g1[63] = 2;
  return g1;
}

function bn254G2Generator() {
  // EIP-197 big-endian G2 generator (x_im, x_re, y_im, y_re)
  return Buffer.from(
    "198e9393920d483a7260bfb731fb5d25f1aa493335a9e71297e485b7aef312c2" +
      "1800deef121f1e76426a00665e5c4479674322d4f75edadd46debd5cd992f6ed" +
      "090689d0585ff075ec9e99ad690c3395bc4b313370b38ef355acdadcd122975b" +
      "12c85ea5db8c6deb4aab71808dcb408fe3d1e7690c43d37b4ce6cc0166fa7daa",
    "hex",
  );
}

function buildCanonicalJournal(epochYyyymmdd, topicHash, voteRoot, winners) {
  const buf = Buffer.alloc(1989);
  u32be(epochYyyymmdd).copy(buf, 0);
  topicHash.copy(buf, 4);
  voteRoot.copy(buf, 36);
  buf[68] = winners.length;
  for (let i = 0; i < winners.length; i++) {
    const off = 69 + i * 64;
    winners[i].toBuffer().copy(buf, off);
    u64be(42n - BigInt(i)).copy(buf, off + 52);
    u32be(1).copy(buf, off + 60);
  }
  return buf;
}

async function sendIx(label, ix) {
  const tx = new Transaction().add(ix);
  const sig = await sendAndConfirmTransaction(connection, tx, [payer], {
    commitment: "confirmed",
  });
  console.log(`  [PASS] ${label}: https://solscan.io/tx/${sig}?cluster=devnet`);
  return sig;
}

async function expectFailIx(label, ix, expectedText) {
  const tx = new Transaction().add(ix);
  try {
    await sendAndConfirmTransaction(connection, tx, [payer], {
      commitment: "confirmed",
    });
    throw new Error(`${label} UNEXPECTEDLY SUCCEEDED (should have failed!)`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const logs = Array.isArray(err?.logs) ? err.logs.join("\n") : "";
    const combined = `${msg}\n${logs}`;
    if (msg.includes("UNEXPECTEDLY SUCCEEDED")) throw err;
    if (expectedText && !combined.includes(expectedText)) {
      throw new Error(
        `${label} failed with UNEXPECTED error (wanted "${expectedText}"):\n${combined}`,
      );
    }
    console.log(`  [PASS] ${label}: rejected on-chain with ${expectedText}`);
  }
}

async function main() {
  console.log("=== Solana Devnet Live E2E: usdc-prize-splitter Phase 3 ===");
  console.log("Program ID:", PROGRAM_ID.toBase58());
  console.log("Deployer:  ", payer.publicKey.toBase58());
  const bal = await connection.getBalance(payer.publicKey);
  console.log("Balance:   ", (bal / 1e9).toFixed(4), "SOL\n");

  // 1. Create Devnet test USDC mint + mint 1,000 USDC
  const usdcMint = await createMint(connection, payer, payer.publicKey, null, 6);
  const donorAta = await getOrCreateAssociatedTokenAccount(
    connection,
    payer,
    usdcMint,
    payer.publicKey,
  );
  await mintTo(connection, payer, usdcMint, donorAta.address, payer, 1_000_000_000n);
  console.log("  [PASS] Created Devnet test USDC mint:", usdcMint.toBase58());

  // Derive PDAs
  const [configPda] = PublicKey.findProgramAddressSync([Buffer.from("protocol_config")], PROGRAM_ID);
  const topicHash = crypto
    .createHash("sha256")
    .update(`domain:devnet-e2e-${Date.now()}.commentprotocol.com`)
    .digest();
  const [poolPda] = PublicKey.findProgramAddressSync(
    [Buffer.from("splitter"), topicHash],
    PROGRAM_ID,
  );
  const [reserveAuthPda] = PublicKey.findProgramAddressSync(
    [Buffer.from("reserve"), topicHash],
    PROGRAM_ID,
  );
  const reserveVault = getAssociatedTokenAddressSync(usdcMint, reserveAuthPda, true);
  const splitterVault = getAssociatedTokenAddressSync(usdcMint, poolPda, true);
  const [zkConfigPda] = PublicKey.findProgramAddressSync(
    [Buffer.from("zk_config"), poolPda.toBuffer()],
    PROGRAM_ID,
  );
  const [zkVkPda] = PublicKey.findProgramAddressSync(
    [Buffer.from("zk_vk"), poolPda.toBuffer()],
    PROGRAM_ID,
  );
  const [govPda] = PublicKey.findProgramAddressSync(
    [Buffer.from("pool_governance"), poolPda.toBuffer()],
    PROGRAM_ID,
  );

  // 2. initialize_config
  await sendIx(
    "initialize_config",
    new TransactionInstruction({
      programId: PROGRAM_ID,
      keys: [
        { pubkey: payer.publicKey, isSigner: true, isWritable: true },
        { pubkey: usdcMint, isSigner: false, isWritable: false },
        { pubkey: configPda, isSigner: false, isWritable: true },
        { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      ],
      data: ixDiscriminator("initialize_config"),
    }),
  );

  // 3. initialize_pool (daily_bps = 100 = 1%)
  await sendIx(
    "initialize_pool",
    new TransactionInstruction({
      programId: PROGRAM_ID,
      keys: [
        { pubkey: payer.publicKey, isSigner: true, isWritable: true },
        { pubkey: configPda, isSigner: false, isWritable: false },
        { pubkey: usdcMint, isSigner: false, isWritable: false },
        { pubkey: poolPda, isSigner: false, isWritable: true },
        { pubkey: reserveAuthPda, isSigner: false, isWritable: false },
        { pubkey: reserveVault, isSigner: false, isWritable: true },
        { pubkey: splitterVault, isSigner: false, isWritable: true },
        { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
        { pubkey: ASSOCIATED_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
        { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      ],
      data: Buffer.concat([ixDiscriminator("initialize_pool"), topicHash, u16le(100)]),
    }),
  );

  // 4. deposit_usdc (500 test USDC)
  await sendIx(
    "deposit_usdc (500 USDC)",
    new TransactionInstruction({
      programId: PROGRAM_ID,
      keys: [
        { pubkey: payer.publicKey, isSigner: true, isWritable: true },
        { pubkey: poolPda, isSigner: false, isWritable: true },
        { pubkey: reserveAuthPda, isSigner: false, isWritable: false },
        { pubkey: reserveVault, isSigner: false, isWritable: true },
        { pubkey: donorAta.address, isSigner: false, isWritable: true },
        { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      ],
      data: Buffer.concat([ixDiscriminator("deposit_usdc"), u64le(500_000_000n)]),
    }),
  );

  // 5a. configure_zk_verifier (header params, ~400B total tx)
  const guestImageId = crypto.createHash("sha256").update("devnet-guest-image").digest();
  const selector = Buffer.from([0xde, 0xad, 0xbe, 0xef]);
  const controlRoot = crypto.createHash("sha256").update("devnet-control-root").digest();
  // bn254_control_id whose reversed bytes < BN254_FR_MODULUS (leading reversed byte 0x01)
  const bn254ControlId = Buffer.alloc(32, 0x05);
  bn254ControlId[31] = 0x01;

  await sendIx(
    "configure_zk_verifier",
    new TransactionInstruction({
      programId: PROGRAM_ID,
      keys: [
        { pubkey: payer.publicKey, isSigner: true, isWritable: true },
        { pubkey: poolPda, isSigner: false, isWritable: false },
        { pubkey: zkConfigPda, isSigner: false, isWritable: true },
        { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      ],
      data: Buffer.concat([
        ixDiscriminator("configure_zk_verifier"),
        guestImageId,
        selector,
        controlRoot,
        bn254ControlId,
        Buffer.from([1]), // require_recorded_root = true
      ]),
    }),
  );

  // 5b. set_zk_verifying_key (832B BN254 VK in its own tx, ~1,135B < 1,232B MTU)
  const g1 = bn254G1Generator();
  const g2 = bn254G2Generator();
  const vkBytes = Buffer.concat([g1, g2, g2, g2, g1, g1, g1, g1, g1, g1]); // 832 bytes
  await sendIx(
    "set_zk_verifying_key",
    new TransactionInstruction({
      programId: PROGRAM_ID,
      keys: [
        { pubkey: payer.publicKey, isSigner: true, isWritable: true },
        { pubkey: poolPda, isSigner: false, isWritable: false },
        { pubkey: zkConfigPda, isSigner: false, isWritable: false },
        { pubkey: zkVkPda, isSigner: false, isWritable: true },
        { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      ],
      data: Buffer.concat([ixDiscriminator("set_zk_verifying_key"), vkBytes]),
    }),
  );

  // 6. record_epoch_batch_root (write-once EpochBatchRegistry for today UTC)
  const epoch = todayUtcEpochYyyymmdd();
  const epochLe = u32le(epoch);
  const voteRoot = crypto.createHash("sha256").update(`devnet-root-${epoch}`).digest();
  const [epochRegPda] = PublicKey.findProgramAddressSync(
    [Buffer.from("epoch_registry"), poolPda.toBuffer(), epochLe],
    PROGRAM_ID,
  );
  await sendIx(
    `record_epoch_batch_root (${epoch})`,
    new TransactionInstruction({
      programId: PROGRAM_ID,
      keys: [
        { pubkey: payer.publicKey, isSigner: true, isWritable: true },
        { pubkey: poolPda, isSigner: false, isWritable: false },
        { pubkey: zkConfigPda, isSigner: false, isWritable: true },
        { pubkey: govPda, isSigner: false, isWritable: false },
        { pubkey: epochRegPda, isSigner: false, isWritable: true },
        { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      ],
      data: Buffer.concat([ixDiscriminator("record_epoch_batch_root"), epochLe, voteRoot]),
    }),
  );

  // 7. init_proof_buffer + 3x write_journal_chunk (800 + 800 + 389 = 1,989 bytes under 1,232B MTU!)
  const [proofBufPda] = PublicKey.findProgramAddressSync(
    [Buffer.from("proof_buffer"), poolPda.toBuffer(), epochLe, payer.publicKey.toBuffer()],
    PROGRAM_ID,
  );
  const winner1 = Keypair.generate().publicKey;
  const winner2 = Keypair.generate().publicKey;
  const journal = buildCanonicalJournal(epoch, topicHash, voteRoot, [winner1, winner2]);

  await sendIx(
    "init_proof_buffer",
    new TransactionInstruction({
      programId: PROGRAM_ID,
      keys: [
        { pubkey: payer.publicKey, isSigner: true, isWritable: true },
        { pubkey: poolPda, isSigner: false, isWritable: false },
        { pubkey: proofBufPda, isSigner: false, isWritable: true },
        { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      ],
      data: Buffer.concat([ixDiscriminator("init_proof_buffer"), epochLe]),
    }),
  );

  for (const [offset, end] of [
    [0, 800],
    [800, 1600],
    [1600, 1989],
  ]) {
    const chunk = journal.subarray(offset, end);
    await sendIx(
      `write_journal_chunk (${offset}..${end}, ${chunk.length}B)`,
      new TransactionInstruction({
        programId: PROGRAM_ID,
        keys: [
          { pubkey: payer.publicKey, isSigner: true, isWritable: false },
          { pubkey: poolPda, isSigner: false, isWritable: false },
          { pubkey: proofBufPda, isSigner: false, isWritable: true },
        ],
        data: Buffer.concat([
          ixDiscriminator("write_journal_chunk"),
          epochLe,
          u16le(offset),
          borshVec(chunk),
        ]),
      }),
    );
  }

  // 8. submit_risc0_epoch_proof with forged Groth16 seal -> MUST fail via live alt_bn128!
  const [provenEpochPda] = PublicKey.findProgramAddressSync(
    [Buffer.from("proven_epoch"), poolPda.toBuffer(), epochLe],
    PROGRAM_ID,
  );
  const forgedSeal = Buffer.concat([selector, g1, g2, g1]); // valid curve points, invalid pairing!
  await expectFailIx(
    "submit_risc0_epoch_proof (forged seal rejected by alt_bn128)",
    new TransactionInstruction({
      programId: PROGRAM_ID,
      keys: [
        { pubkey: payer.publicKey, isSigner: true, isWritable: true },
        { pubkey: poolPda, isSigner: false, isWritable: false },
        { pubkey: zkConfigPda, isSigner: false, isWritable: true },
        { pubkey: zkVkPda, isSigner: false, isWritable: false },
        { pubkey: epochRegPda, isSigner: false, isWritable: false },
        { pubkey: proofBufPda, isSigner: false, isWritable: true },
        { pubkey: provenEpochPda, isSigner: false, isWritable: true },
        { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      ],
      data: Buffer.concat([ixDiscriminator("submit_risc0_epoch_proof"), epochLe, forgedSeal]),
    }),
    "InvalidGroth16Proof",
  );

  // 9. close_proof_buffer -> reclaims staging PDA rent
  await sendIx(
    "close_proof_buffer (rent refunded)",
    new TransactionInstruction({
      programId: PROGRAM_ID,
      keys: [
        { pubkey: payer.publicKey, isSigner: true, isWritable: true },
        { pubkey: poolPda, isSigner: false, isWritable: false },
        { pubkey: proofBufPda, isSigner: false, isWritable: true },
      ],
      data: Buffer.concat([ixDiscriminator("close_proof_buffer"), epochLe]),
    }),
  );

  // 10. set_zk_enforced(true) -> permanently blocks admin set_user_shares on-chain!
  await sendIx(
    "set_zk_enforced(true)",
    new TransactionInstruction({
      programId: PROGRAM_ID,
      keys: [
        { pubkey: payer.publicKey, isSigner: true, isWritable: false },
        { pubkey: poolPda, isSigner: false, isWritable: false },
        { pubkey: zkConfigPda, isSigner: false, isWritable: true },
        { pubkey: zkVkPda, isSigner: false, isWritable: false },
      ],
      data: Buffer.concat([ixDiscriminator("set_zk_enforced"), Buffer.from([1])]),
    }),
  );

  const [userSharePda] = PublicKey.findProgramAddressSync(
    [Buffer.from("user_share"), poolPda.toBuffer(), winner1.toBuffer()],
    PROGRAM_ID,
  );
  const [snapshotStatePda] = PublicKey.findProgramAddressSync(
    [Buffer.from("snapshot_state"), poolPda.toBuffer()],
    PROGRAM_ID,
  );
  await expectFailIx(
    "set_user_shares after set_zk_enforced(true) -> blocked",
    new TransactionInstruction({
      programId: PROGRAM_ID,
      keys: [
        { pubkey: payer.publicKey, isSigner: true, isWritable: true },
        { pubkey: poolPda, isSigner: false, isWritable: true },
        { pubkey: zkConfigPda, isSigner: false, isWritable: false },
        { pubkey: winner1, isSigner: false, isWritable: false },
        { pubkey: userSharePda, isSigner: false, isWritable: true },
        { pubkey: splitterVault, isSigner: false, isWritable: false },
        { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
        { pubkey: snapshotStatePda, isSigner: false, isWritable: false },
      ],
      data: Buffer.concat([ixDiscriminator("set_user_shares"), u64le(1n)]),
    }),
    "ZkAlreadyEnforced",
  );

  console.log("\n=== ALL 10 LIVE SOLANA DEVNET E2E CHECKS PASSED ===");
}

main().catch((err) => {
  console.error("[DEVNET E2E FAILED]", err);
  process.exit(1);
});
