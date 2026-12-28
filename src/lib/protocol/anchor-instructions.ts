import { createHash } from "node:crypto";
import {
  PublicKey,
  SystemProgram,
  TransactionInstruction,
} from "@solana/web3.js";
import {
  MAX_SNAPSHOT_MERKLE_DEPTH,
  REPUTATION_LEAF_V1_LEN,
  isValidEpochYyyymmdd,
} from "./reputation-leaf";



export const CONFIG_FACTORY = "6ZcvTkx4n2VKr24ce2AnKpo55iXKNudRdyLYwkZEVDEh";

export const DEFAULT_MAINNET_CONFIG_ID = "commentzrus-prod";

export const DEFAULT_DEVNET_CONFIG_ID = "commentzrus-staging";



/** Anchor `global:<name>` instruction discriminator (first 8 bytes of sha256). */

export function ixDiscriminator(name: string): Buffer {

  return createHash("sha256").update(`global:${name}`).digest().subarray(0, 8);

}



/** UTF-8 label zero-padded to 32 bytes. Throws if UTF-8 byte length exceeds 32 bytes. */

export function labelToBytes32(label: string): Uint8Array {

  const byteLength = Buffer.byteLength(label, "utf8");

  if (byteLength > 32) {

    throw new Error(`Label exceeds 32 UTF-8 bytes (${byteLength} bytes)`);

  }

  const buf = Buffer.alloc(32);

  buf.write(label, 0, "utf8");

  return new Uint8Array(buf);

}



/** Matches on-chain `register_app` / post-deploy-init (UTF-8 label, zero-padded). */

export function appIdToOnChainBytes(appId: string): Uint8Array {

  return labelToBytes32(appId);

}



export function configIdToBytes(configId: string): Uint8Array {

  return labelToBytes32(configId);

}



export function resolveConfigId(): string {

  const fromEnv = process.env.COMMENT_PROTOCOL_CONFIG_ID?.trim();

  if (fromEnv) return fromEnv;

  const rpc = process.env.SOLANA_RPC_URL?.trim() ?? "";

  if (rpc.includes("mainnet")) return DEFAULT_MAINNET_CONFIG_ID;

  if (process.env.NODE_ENV === "production") return DEFAULT_MAINNET_CONFIG_ID;

  return DEFAULT_DEVNET_CONFIG_ID;

}



export function findConfigPda(programId: PublicKey, configId?: string): PublicKey {

  const id = configId ?? resolveConfigId();

  return PublicKey.findProgramAddressSync(

    [Buffer.from("config"), Buffer.from(configIdToBytes(id))],

    programId,

  )[0];

}



export function findAppRegistryPda(

  programId: PublicKey,

  configPda: PublicKey,

  appId: string,

): PublicKey {

  return PublicKey.findProgramAddressSync(

    [Buffer.from("app"), configPda.toBuffer(), Buffer.from(appIdToOnChainBytes(appId))],

    programId,

  )[0];

}



export function findCommentBatchPda(

  programId: PublicKey,

  configPda: PublicKey,

  appId: string,

  batchId: bigint,

): PublicKey {

  const appBytes = appIdToOnChainBytes(appId);

  const batchSeed = Buffer.alloc(8);

  batchSeed.writeBigUInt64LE(batchId);

  return PublicKey.findProgramAddressSync(

    [Buffer.from("batch"), configPda.toBuffer(), Buffer.from(appBytes), batchSeed],

    programId,

  )[0];

}



/** Anchor account data offset for `AppRegistry.default_batch_authority` (after 8-byte discriminator). */

export const APP_REGISTRY_BATCH_AUTHORITY_OFFSET = 8 + 32 + 32 + 32 + 32;



export function readAppBatchAuthority(appAccountData: Buffer): PublicKey | null {

  if (appAccountData.length < APP_REGISTRY_BATCH_AUTHORITY_OFFSET + 32) return null;

  return new PublicKey(

    appAccountData.subarray(

      APP_REGISTRY_BATCH_AUTHORITY_OFFSET,

      APP_REGISTRY_BATCH_AUTHORITY_OFFSET + 32,

    ),

  );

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



export function findUserProfilePda(

  programId: PublicKey,

  configPda: PublicKey,

  owner: PublicKey,

): PublicKey {

  return PublicKey.findProgramAddressSync(

    [Buffer.from("profile"), configPda.toBuffer(), owner.toBuffer()],

    programId,

  )[0];

}



export function buildCreateUserProfileInstruction(params: {

  programId: PublicKey;

  configPda: PublicKey;

  owner: PublicKey;

  userProfilePda: PublicKey;

  profileCidHash: Uint8Array;

}): TransactionInstruction {

  if (params.profileCidHash.length !== 32) {

    throw new Error("Expected 32-byte profile_cid_hash");

  }

  const data = Buffer.concat([

    ixDiscriminator("create_user_profile"),

    Buffer.from(params.profileCidHash),

  ]);

  return new TransactionInstruction({

    programId: params.programId,

    keys: [

      { pubkey: params.configPda, isSigner: false, isWritable: false },

      { pubkey: params.owner, isSigner: true, isWritable: true },

      { pubkey: params.userProfilePda, isSigner: false, isWritable: true },

      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },

    ],

    data,

  });

}



/** @deprecated Use findAppRegistryPda(programId, configPda, appId) */

export function findAppRegistryPdaLegacy(programId: PublicKey, appId: string): PublicKey {

  const configPda = findConfigPda(programId);

  return findAppRegistryPda(programId, configPda, appId);

}



/** @deprecated Use findCommentBatchPda(programId, configPda, appId, batchId) */

export function findCommentBatchPdaLegacy(

  programId: PublicKey,

  appId: string,

  batchId: bigint,

): PublicKey {

  const configPda = findConfigPda(programId);

  return findCommentBatchPda(programId, configPda, appId, batchId);

}

function encodeEpochU32LE(epochYyyymmdd: number): Buffer {
  if (!isValidEpochYyyymmdd(epochYyyymmdd)) {
    throw new Error(`Invalid Gregorian epochYyyymmdd: ${epochYyyymmdd}`);
  }
  const buf = Buffer.alloc(4);
  buf.writeUInt32LE(epochYyyymmdd, 0);
  return buf;
}

/**
 * Derives the on-chain `ReputationSnapshot` PDA on the `comment-protocol` program:
 * `seeds = [b"rep_snapshot", config_pda, &epoch_yyyymmdd.to_le_bytes()]`.
 */
export function findReputationSnapshotPda(
  programId: PublicKey,
  configPda: PublicKey,
  epochYyyymmdd: number,
): PublicKey {
  const epochSeed = encodeEpochU32LE(epochYyyymmdd);
  return PublicKey.findProgramAddressSync(
    [Buffer.from("rep_snapshot"), configPda.toBuffer(), epochSeed],
    programId,
  )[0];
}

/**
 * Builds the admin-only `record_reputation_snapshot` Anchor instruction for `comment-protocol`:
 * `record_reputation_snapshot(epoch_yyyymmdd: u32, reputation_root: [u8; 32], manifest_cid_hash: [u8; 32], leaf_count: u32)`.
 */
export function buildRecordReputationSnapshotInstruction(params: {
  programId: PublicKey;
  configPda: PublicKey;
  admin: PublicKey;
  reputationSnapshotPda?: PublicKey;
  epochYyyymmdd: number;
  reputationRoot: Uint8Array;
  manifestCidHash: Uint8Array;
  leafCount: number;
}): TransactionInstruction {
  if (params.reputationRoot.length !== 32 || params.manifestCidHash.length !== 32) {
    throw new Error("Expected 32-byte reputationRoot and manifestCidHash");
  }
  if (!Number.isInteger(params.leafCount) || params.leafCount <= 0 || params.leafCount > 0xffffffff) {
    throw new Error(`Invalid leafCount: ${params.leafCount}`);
  }

  const epochBuf = encodeEpochU32LE(params.epochYyyymmdd);
  const leafCountBuf = Buffer.alloc(4);
  leafCountBuf.writeUInt32LE(params.leafCount, 0);

  const snapshotPda =
    params.reputationSnapshotPda ??
    findReputationSnapshotPda(params.programId, params.configPda, params.epochYyyymmdd);

  const data = Buffer.concat([
    ixDiscriminator("record_reputation_snapshot"),
    epochBuf,
    Buffer.from(params.reputationRoot),
    Buffer.from(params.manifestCidHash),
    leafCountBuf,
  ]);

  return new TransactionInstruction({
    programId: params.programId,
    keys: [
      { pubkey: params.configPda, isSigner: false, isWritable: false },
      { pubkey: params.admin, isSigner: true, isWritable: true },
      { pubkey: snapshotPda, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data,
  });
}

/**
 * Derives the companion `UserProfileSnapshotState` PDA for `comment-protocol`
 * enforcing monotonic `last_synced_epoch` (C-V4-10):
 * seeds = `[b"profile_snapshot", config_pda, owner_pubkey]`.
 */
export function findUserProfileSnapshotStatePda(
  programId: PublicKey,
  configPda: PublicKey,
  owner: PublicKey,
): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("profile_snapshot"), configPda.toBuffer(), owner.toBuffer()],
    programId,
  )[0];
}

/**
 * Builds the `sync_user_profile_from_snapshot` Anchor instruction for `comment-protocol`:
 * `sync_user_profile_from_snapshot(epoch_yyyymmdd: u32, leaf_bytes: [u8; 77], leaf_index: u32, merkle_proof: Vec<[u8; 32]>)`.
 *
 * When `payer` + `profileSnapshotStatePda` (or `userOwner`) are provided, emits the full 6-account
 * C-V4-10 monotonic ABI `[config, reputation_snapshot, user_profile, payer, profile_snapshot_state, system_program]`.
 */
export function buildSyncUserProfileFromSnapshotInstruction(params: {
  programId: PublicKey;
  configPda: PublicKey;
  reputationSnapshotPda?: PublicKey;
  userProfilePda: PublicKey;
  payer?: PublicKey;
  userOwner?: PublicKey;
  profileSnapshotStatePda?: PublicKey;
  epochYyyymmdd: number;
  leafBytes: Uint8Array;
  leafIndex: number;
  merkleProof: Uint8Array[];
}): TransactionInstruction {
  if (params.leafBytes.length !== REPUTATION_LEAF_V1_LEN) {
    throw new Error(
      `Expected ${REPUTATION_LEAF_V1_LEN}-byte REPUTATION_LEAF_V1 leafBytes, got ${params.leafBytes.length}`,
    );
  }
  if (!Number.isInteger(params.leafIndex) || params.leafIndex < 0 || params.leafIndex > 0xffffffff) {
    throw new Error(`Invalid leafIndex: ${params.leafIndex}`);
  }
  if (params.merkleProof.length > MAX_SNAPSHOT_MERKLE_DEPTH) {
    throw new Error(
      `merkleProof depth ${params.merkleProof.length} exceeds max ${MAX_SNAPSHOT_MERKLE_DEPTH}`,
    );
  }
  for (let i = 0; i < params.merkleProof.length; i++) {
    if (params.merkleProof[i].length !== 32) {
      throw new Error(`Expected 32-byte Merkle sibling at index ${i}`);
    }
  }

  const epochBuf = encodeEpochU32LE(params.epochYyyymmdd);
  const leafIndexBuf = Buffer.alloc(4);
  leafIndexBuf.writeUInt32LE(params.leafIndex, 0);
  const proofLenBuf = Buffer.alloc(4);
  proofLenBuf.writeUInt32LE(params.merkleProof.length, 0);

  const snapshotPda =
    params.reputationSnapshotPda ??
    findReputationSnapshotPda(params.programId, params.configPda, params.epochYyyymmdd);

  const data = Buffer.concat([
    ixDiscriminator("sync_user_profile_from_snapshot"),
    epochBuf,
    Buffer.from(params.leafBytes),
    leafIndexBuf,
    proofLenBuf,
    ...params.merkleProof.map((node) => Buffer.from(node)),
  ]);

  const keys = [
    { pubkey: params.configPda, isSigner: false, isWritable: false },
    { pubkey: snapshotPda, isSigner: false, isWritable: false },
    { pubkey: params.userProfilePda, isSigner: false, isWritable: true },
  ];

  const snapshotStatePda =
    params.profileSnapshotStatePda ??
    (params.userOwner
      ? findUserProfileSnapshotStatePda(params.programId, params.configPda, params.userOwner)
      : undefined);

  if (params.payer && snapshotStatePda) {
    keys.push(
      { pubkey: params.payer, isSigner: true, isWritable: true },
      { pubkey: snapshotStatePda, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    );
  }

  return new TransactionInstruction({
    programId: params.programId,
    keys,
    data,
  });
}


