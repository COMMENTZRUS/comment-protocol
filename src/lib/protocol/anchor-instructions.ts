import { createHash } from "node:crypto";
import {
  PublicKey,
  SystemProgram,
  TransactionInstruction,
} from "@solana/web3.js";

/** Anchor `global:<name>` instruction discriminator (first 8 bytes of sha256). */
export function ixDiscriminator(name: string): Buffer {
  return createHash("sha256").update(`global:${name}`).digest().subarray(0, 8);
}

/** Matches on-chain `register_app` / post-deploy-init (UTF-8 label, zero-padded). */
export function appIdToOnChainBytes(appId: string): Uint8Array {
  const buf = Buffer.alloc(32);
  buf.write(appId, 0, "utf8");
  return new Uint8Array(buf);
}

/** Anchor account data offset for `AppRegistry.default_batch_authority` (after 8-byte discriminator). */
export const APP_REGISTRY_BATCH_AUTHORITY_OFFSET = 8 + 32 + 32 + 32;

export function readAppBatchAuthority(appAccountData: Buffer): PublicKey | null {
  if (appAccountData.length < APP_REGISTRY_BATCH_AUTHORITY_OFFSET + 32) return null;
  return new PublicKey(
    appAccountData.subarray(
      APP_REGISTRY_BATCH_AUTHORITY_OFFSET,
      APP_REGISTRY_BATCH_AUTHORITY_OFFSET + 32,
    ),
  );
}

export function findConfigPda(programId: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([Buffer.from("config")], programId)[0];
}

export function findAppRegistryPda(programId: PublicKey, appId: string): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("app"), Buffer.from(appIdToOnChainBytes(appId))],
    programId,
  )[0];
}

export function findCommentBatchPda(
  programId: PublicKey,
  appId: string,
  batchId: bigint,
): PublicKey {
  const appBytes = appIdToOnChainBytes(appId);
  const batchSeed = Buffer.alloc(8);
  batchSeed.writeBigUInt64LE(batchId);
  return PublicKey.findProgramAddressSync(
    [Buffer.from("batch"), Buffer.from(appBytes), batchSeed],
    programId,
  )[0];
}

/** Single-leaf Merkle batch attestation for one indexed comment (committer = batch_authority). */
export function buildCommitBatchInstruction(params: {
  programId: PublicKey;
  configPda: PublicKey;
  appRegistryPda: PublicKey;
  batchAuthority: PublicKey;
  commentBatchPda: PublicKey;
  batchId: bigint;
  treeIdHash: Uint8Array;
  merkleRoot: Uint8Array;
  manifestCidHash: Uint8Array;
  leafCount: number;
}): TransactionInstruction {
  if (
    params.treeIdHash.length !== 32 ||
    params.merkleRoot.length !== 32 ||
    params.manifestCidHash.length !== 32
  ) {
    throw new Error("Expected 32-byte hashes for batch commitment");
  }

  const data = Buffer.concat([
    ixDiscriminator("commit_batch"),
    (() => {
      const b = Buffer.alloc(8);
      b.writeBigUInt64LE(params.batchId);
      return b;
    })(),
    Buffer.from(params.treeIdHash),
    Buffer.from(params.merkleRoot),
    Buffer.from(params.manifestCidHash),
    (() => {
      const b = Buffer.alloc(4);
      b.writeUInt32LE(params.leafCount);
      return b;
    })(),
  ]);

  return new TransactionInstruction({
    programId: params.programId,
    keys: [
      { pubkey: params.configPda, isSigner: false, isWritable: false },
      { pubkey: params.appRegistryPda, isSigner: false, isWritable: false },
      { pubkey: params.batchAuthority, isSigner: true, isWritable: true },
      { pubkey: params.commentBatchPda, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data,
  });
}

/** Stable u64 batch id from protocol comment id (first 8 bytes of sha256). */
export function batchIdFromCommentId(commentId: string): bigint {
  const digest = createHash("sha256").update(commentId, "utf8").digest();
  return digest.readBigUInt64LE(0);
}
