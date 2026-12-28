import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID } from "@solana/spl-token";
import {
  buildRfc6962MerkleTree,
  getRfc6962MerkleProof,
  rfc6962LeafHash,
} from "@ftdp/da-anchor";

const mockPrisma = vi.hoisted(() => ({
  user: {
    findMany: vi.fn(),
  },
  comment: {
    groupBy: vi.fn(),
  },
  meme: {
    groupBy: vi.fn(),
  },
  protocolComment: {
    groupBy: vi.fn(),
  },
  reputationSnapshot: {
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    deleteMany: vi.fn(),
    create: vi.fn(),
  },
  reputationSnapshotEntry: {
    createMany: vi.fn(),
    findFirst: vi.fn(),
    findMany: vi.fn(),
  },
  $transaction: vi.fn(),
}));

const mockCommitter = vi.hoisted(() => ({
  anchorSolanaMemo: vi.fn(),
}));

const mockIpfs = vi.hoisted(() => ({
  pinJsonObject: vi.fn(),
  isSyntheticCid: vi.fn(() => false),
}));

const mockArweave = vi.hoisted(() => ({
  uploadJsonToArweave: vi.fn(),
  arweaveTxUrl: vi.fn((txId: string) => `https://arweave.net/${txId}`),
}));

const mockStreak = vi.hoisted(() => ({
  computeUserStreaksBatch: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({ prisma: mockPrisma }));
vi.mock("@/lib/protocol/committer", () => mockCommitter);
vi.mock("@/lib/protocol/ipfs", () => mockIpfs);
vi.mock("@/lib/protocol/arweave", () => mockArweave);
vi.mock("@/lib/streak", () => mockStreak);

import {
  FLAG_GITCOIN_VERIFIED,
  FLAG_HUMANITY_VERIFIED,
  FLAG_OG69_VERIFIED,
  FLAG_POH_ELIGIBLE,
  MAX_SNAPSHOT_SHARE_WEIGHT,
  OG69_REPUTATION_BOOST_MICRO_USDC,
  POH_COMMENT_THRESHOLD,
  REPUTATION_LEAF_V1_LEN,
  REPUTATION_LEAF_V1_VERSION,
  base58ToBytes32,
  bytes32ToBase58,
  bytesToHex,
  compareBytes32Lex,
  computeDeterministicSnapshotShareWeight,
  computeSnapshotFlags,
  decodeReputationLeafV1,
  encodeReputationLeafV1,
  epochDateToYyyymmdd,
  hexToBytes,
  isReputationLeafPohEligible,
  isValidEpochYyyymmdd,
  verifyReputationLeafProofAsync,
  yyyymmddToEpochDate,
} from "@/lib/protocol/reputation-leaf";
import {
  buildRecordReputationSnapshotInstruction,
  buildSyncUserProfileFromSnapshotInstruction,
  findConfigPda,
  findReputationSnapshotPda,
  findUserProfilePda,
  ixDiscriminator,
} from "@/lib/protocol/anchor-instructions";
import {
  buildApplySnapshotWinnersChunkInstruction,
  buildClearPreviousSnapshotSharesChunkInstruction,
  buildDripDailyFromSnapshotInstruction,
  buildRecordSplitterReputationSnapshotInstruction,
  derivePoolGovernancePda,
  deriveReputationSnapshotEpochPda,
  deriveSnapshotStatePda,
} from "@/lib/prize-pools/multisplitter-sync";
import {
  MIN_SNAPSHOT_FEED_SECRET_LENGTH,
  TOPNEWS_FEED_TIMEOUT_MS,
  createAndAnchorReputationSnapshot,
  resolveSnapshotEntryMerkleProof,
  resolveTopNewsFeedConfig,
} from "@/lib/protocol/reputation-snapshot";

function anchorDisc(name: string): Buffer {
  return crypto.createHash("sha256").update(`global:${name}`).digest().subarray(0, 8);
}

describe("REPUTATION_LEAF_V1 binary spec, RFC-6962 Merkle proofs, PoH gate & share weights", () => {
  it("reputation-leaf.ts has zero node:* imports so browser components can import it directly", () => {
    const filePath = path.resolve(
      process.cwd(),
      "src/lib/protocol/reputation-leaf.ts",
    );
    const src = fs.readFileSync(filePath, "utf8");
    expect(src).not.toMatch(/from\s+["']node:/);
    expect(src).not.toMatch(/require\(["']node:/);
  });

  it("encodes and decodes 77-byte REPUTATION_LEAF_V1 with exact little-endian byte offsets", () => {
    const kp = Keypair.generate();
    const walletB58 = kp.publicKey.toBase58();
    const expectedWalletBytes = kp.publicKey.toBytes();

    const encoded = encodeReputationLeafV1({
      epochYyyymmdd: 20261226,
      wallet: walletB58,
      karma: BigInt(-123456789012),
      reputationMicroUsdc: OG69_REPUTATION_BOOST_MICRO_USDC + BigInt(42_500_000),
      commentCount: 147,
      upvotesReceived: 9876,
      downvotesReceived: 321,
      streakDays: 19,
      humanityVerified: true,
      gitcoinVerified: false,
      og69Verified: true,
    });

    expect(encoded.length).toBe(REPUTATION_LEAF_V1_LEN);
    expect(REPUTATION_LEAF_V1_LEN).toBe(77);

    // Inspect raw little-endian offsets manually via DataView
    const view = new DataView(encoded.buffer, encoded.byteOffset, encoded.byteLength);
    expect(view.getUint8(0)).toBe(REPUTATION_LEAF_V1_VERSION);
    expect(view.getUint32(1, true)).toBe(20261226);
    expect(Buffer.from(encoded.slice(5, 37))).toEqual(Buffer.from(expectedWalletBytes));
    expect(view.getBigInt64(37, true)).toBe(BigInt(-123456789012));
    expect(view.getBigUint64(45, true)).toBe(
      OG69_REPUTATION_BOOST_MICRO_USDC + BigInt(42_500_000),
    );
    expect(view.getUint32(53, true)).toBe(147);
    expect(view.getUint32(57, true)).toBe(9876);
    expect(view.getUint32(61, true)).toBe(321);
    expect(view.getUint32(65, true)).toBe(19);
    const expectedFlags =
      FLAG_HUMANITY_VERIFIED | FLAG_OG69_VERIFIED | FLAG_POH_ELIGIBLE;
    expect(view.getUint8(69)).toBe(expectedFlags);
    expect(Array.from(encoded.slice(70, 77))).toEqual([0, 0, 0, 0, 0, 0, 0]);

    // Round-trip decode (both Uint8Array and 154-char hex)
    const hex = bytesToHex(encoded);
    expect(hex.length).toBe(154);
    const decoded = decodeReputationLeafV1(hex);
    expect(decoded.version).toBe(1);
    expect(decoded.epochYyyymmdd).toBe(20261226);
    expect(decoded.wallet).toBe(walletB58);
    expect(decoded.karma).toBe(BigInt(-123456789012));
    expect(decoded.reputationMicroUsdc).toBe(
      OG69_REPUTATION_BOOST_MICRO_USDC + BigInt(42_500_000),
    );
    expect(decoded.commentCount).toBe(147);
    expect(decoded.upvotesReceived).toBe(9876);
    expect(decoded.downvotesReceived).toBe(321);
    expect(decoded.streakDays).toBe(19);
    expect(decoded.flags).toBe(expectedFlags);
    expect(decoded.humanityVerified).toBe(true);
    expect(decoded.gitcoinVerified).toBe(false);
    expect(decoded.og69Verified).toBe(true);
    expect(decoded.pohEligible).toBe(true);
  });

  it("validates Base58, Gregorian epoch dates, reserved bytes, and flag consistency strictly", () => {
    // System program (32 zero bytes -> 32 leading '1's) round-trips in Base58 helper
    const sysBytes = base58ToBytes32(SystemProgram.programId.toBase58());
    expect(sysBytes.length).toBe(32);
    expect(Array.from(sysBytes).every((b) => b === 0)).toBe(true);
    expect(bytes32ToBase58(sysBytes)).toBe(SystemProgram.programId.toBase58());

    // Epoch date conversions & leap year checks
    expect(epochDateToYyyymmdd("2026-12-26")).toBe(20261226);
    expect(yyyymmddToEpochDate(20261226)).toBe("2026-12-26");
    expect(isValidEpochYyyymmdd(20280229)).toBe(true); // 2028 is leap year
    expect(isValidEpochYyyymmdd(20260229)).toBe(false); // 2026 is not
    expect(isValidEpochYyyymmdd(20261301)).toBe(false);
    expect(() => epochDateToYyyymmdd("2026-02-29")).toThrow();

    const valid = encodeReputationLeafV1({
      epochYyyymmdd: 20261226,
      wallet: Keypair.generate().publicKey.toBase58(),
      karma: BigInt(10),
      reputationMicroUsdc: BigInt(0),
      commentCount: 5,
      upvotesReceived: 3,
      downvotesReceived: 0,
      streakDays: 2,
    });

    // Reject wrong version
    const badVersion = new Uint8Array(valid);
    badVersion[0] = 2;
    expect(() => decodeReputationLeafV1(badVersion)).toThrow(/version/i);

    // Reject all-zero wallet
    const zeroWallet = new Uint8Array(valid);
    zeroWallet.fill(0, 5, 37);
    expect(() => decodeReputationLeafV1(zeroWallet)).toThrow(/wallet/i);

    // Reject non-zero reserved byte
    const badReserved = new Uint8Array(valid);
    badReserved[74] = 1;
    expect(() => decodeReputationLeafV1(badReserved)).toThrow(/reserved/i);

    // Reject unknown flag bit
    const badFlagBit = new Uint8Array(valid);
    badFlagBit[69] |= 0x10;
    expect(() => decodeReputationLeafV1(badFlagBit)).toThrow(/flag/i);

    // Reject inconsistent FLAG_POH_ELIGIBLE (commentCount=5 < 100 but FLAG_POH_ELIGIBLE cleared)
    const badPoh = new Uint8Array(valid);
    badPoh[69] &= ~FLAG_POH_ELIGIBLE;
    expect(() => decodeReputationLeafV1(badPoh)).toThrow(/FLAG_POH_ELIGIBLE/);
  });

  it("enforces the 100-comment PoH gate and computes deterministic Mode 0 & Mode 1 share weights", () => {
    expect(POH_COMMENT_THRESHOLD).toBe(100);

    // < 100 comments unverified -> eligible
    expect(
      isReputationLeafPohEligible({
        commentCount: 99,
        humanityVerified: false,
        gitcoinVerified: false,
      }),
    ).toBe(true);

    // >= 100 comments unverified -> NOT eligible (even with OG69!)
    expect(
      isReputationLeafPohEligible({
        commentCount: 100,
        humanityVerified: false,
        gitcoinVerified: false,
      }),
    ).toBe(false);
    const ogOnlyFlags = computeSnapshotFlags({
      commentCount: 100,
      humanityVerified: false,
      gitcoinVerified: false,
      og69Verified: true,
    });
    expect(ogOnlyFlags).toBe(FLAG_OG69_VERIFIED);
    expect((ogOnlyFlags & FLAG_POH_ELIGIBLE) === 0).toBe(true);

    // >= 100 comments with Humanity or Gitcoin -> eligible
    expect(
      isReputationLeafPohEligible({
        commentCount: 100,
        humanityVerified: true,
        gitcoinVerified: false,
      }),
    ).toBe(true);
    expect(
      isReputationLeafPohEligible({
        commentCount: 500,
        humanityVerified: false,
        gitcoinVerified: true,
      }),
    ).toBe(true);
    const bothFlags = computeSnapshotFlags({
      commentCount: 500,
      humanityVerified: true,
      gitcoinVerified: true,
      og69Verified: false,
    });
    expect(bothFlags).toBe(
      FLAG_HUMANITY_VERIFIED | FLAG_GITCOIN_VERIFIED | FLAG_POH_ELIGIBLE,
    );

    // Share weights: Mode 0 (Top-30 Equal) always returns 1
    expect(
      computeDeterministicSnapshotShareWeight(
        { karma: BigInt(99999), reputationMicroUsdc: OG69_REPUTATION_BOOST_MICRO_USDC },
        0,
      ),
    ).toBe(1);

    // Mode 1 (On-Chain Reputation Weighted): 1 + max(0, karma/10) + repMicro/1_000_000, capped at 10_000
    expect(
      computeDeterministicSnapshotShareWeight(
        { karma: BigInt(0), reputationMicroUsdc: BigInt(0) },
        1,
      ),
    ).toBe(1);
    expect(
      computeDeterministicSnapshotShareWeight(
        { karma: BigInt(-500), reputationMicroUsdc: BigInt(0) },
        1,
      ),
    ).toBe(1);
    expect(
      computeDeterministicSnapshotShareWeight(
        { karma: BigInt(159), reputationMicroUsdc: BigInt(25_999_999) },
        1,
      ),
    ).toBe(1 + 15 + 25);
    expect(
      computeDeterministicSnapshotShareWeight(
        { karma: BigInt(500), reputationMicroUsdc: OG69_REPUTATION_BOOST_MICRO_USDC },
        1,
      ),
    ).toBe(MAX_SNAPSHOT_SHARE_WEIGHT);
    expect(
      computeDeterministicSnapshotShareWeight(
        {
          karma: (BigInt(1) << BigInt(62)) - BigInt(1),
          reputationMicroUsdc: (BigInt(1) << BigInt(63)) - BigInt(1),
        },
        1,
      ),
    ).toBe(MAX_SNAPSHOT_SHARE_WEIGHT);
  });

  it("matches @ftdp/da-anchor RFC-6962 Merkle trees across sizes 1, 2, 3, 5, and 11 and detects tampering", async () => {
    const sizes = [1, 2, 3, 5, 11];

    for (const count of sizes) {
      const records = Array.from({ length: count }, (_, idx) => {
        const kp = Keypair.generate();
        const walletBytes = kp.publicKey.toBytes();
        const leafBytes = encodeReputationLeafV1({
          epochYyyymmdd: 20261226,
          wallet: walletBytes,
          karma: BigInt(idx * 25 - 10),
          reputationMicroUsdc: BigInt(idx * 5_000_000),
          commentCount: idx * 20,
          upvotesReceived: idx * 12,
          downvotesReceived: idx,
          streakDays: idx % 7,
          humanityVerified: idx % 2 === 0,
          gitcoinVerified: idx % 3 === 0,
          og69Verified: idx === 0,
        });
        return { walletBytes, leafBytes, leafHex: bytesToHex(leafBytes) };
      }).sort((a, b) => compareBytes32Lex(a.walletBytes, b.walletBytes));

      const leafHashes = records.map((r) => rfc6962LeafHash(r.leafBytes));
      const tree = buildRfc6962MerkleTree(leafHashes);

      for (let i = 0; i < count; i++) {
        const proof = getRfc6962MerkleProof(tree.layers, i);
        const res = await verifyReputationLeafProofAsync(
          records[i].leafHex,
          i,
          proof,
          tree.rootHex,
        );
        expect(res.valid).toBe(true);
        expect(res.leafHashHex).toBe(leafHashes[i].toString("hex"));
        expect(res.decoded).not.toBeNull();
        expect(res.decoded!.wallet).toBe(bytes32ToBase58(records[i].walletBytes));

        // Tampered leaf byte MUST fail verification
        const tampered = new Uint8Array(records[i].leafBytes);
        tampered[37] ^= 0x01; // flip lowest karma bit
        const tamperedRes = await verifyReputationLeafProofAsync(
          bytesToHex(tampered),
          i,
          proof,
          tree.rootHex,
        );
        expect(tamperedRes.valid).toBe(false);

        // Wrong leafIndex MUST fail verification
        if (count > 1) {
          const wrongIndex = (i + 1) % count;
          const wrongIdxRes = await verifyReputationLeafProofAsync(
            records[i].leafHex,
            wrongIndex,
            proof,
            tree.rootHex,
          );
          expect(wrongIdxRes.valid).toBe(false);
        }

        // Tampered proof sibling MUST fail verification
        if (proof.length > 0) {
          const badProof = [...proof];
          const firstBytes = hexToBytes(badProof[0], 32);
          firstBytes[0] ^= 0xff;
          badProof[0] = bytesToHex(firstBytes);
          const badProofRes = await verifyReputationLeafProofAsync(
            records[i].leafHex,
            i,
            badProof,
            tree.rootHex,
          );
          expect(badProofRes.valid).toBe(false);
        }

        // Wrong root MUST fail verification
        const badRootBytes = hexToBytes(tree.rootHex, 32);
        badRootBytes[31] ^= 0x01;
        const badRootRes = await verifyReputationLeafProofAsync(
          records[i].leafHex,
          i,
          proof,
          bytesToHex(badRootBytes),
        );
        expect(badRootRes.valid).toBe(false);
      }
    }
  });
});

describe("Solana Anchor PDA derivation & instruction layouts (comment-protocol + usdc-prize-splitter)", () => {
  it("builds comment-protocol record_reputation_snapshot and sync_user_profile_from_snapshot matching Rust ABI", () => {
    const programId = new PublicKey("3ft8KQ6hA98SdfH3j8RDVpfpFCHpzoZn4zsVRUzVaPdY");
    const configPda = findConfigPda(programId, "commentzrus-prod");
    const admin = Keypair.generate().publicKey;
    const owner = Keypair.generate().publicKey;
    const epochYyyymmdd = 20261226;

    const epochSeed = Buffer.alloc(4);
    epochSeed.writeUInt32LE(epochYyyymmdd, 0);
    const [expectedSnapshotPda] = PublicKey.findProgramAddressSync(
      [Buffer.from("rep_snapshot"), configPda.toBuffer(), epochSeed],
      programId,
    );
    const derivedSnapshotPda = findReputationSnapshotPda(
      programId,
      configPda,
      epochYyyymmdd,
    );
    expect(derivedSnapshotPda.toBase58()).toBe(expectedSnapshotPda.toBase58());

    const root = new Uint8Array(32).fill(0xaa);
    const cidHash = new Uint8Array(32).fill(0xbb);
    const recordIx = buildRecordReputationSnapshotInstruction({
      programId,
      configPda,
      admin,
      epochYyyymmdd,
      reputationRoot: root,
      manifestCidHash: cidHash,
      leafCount: 42,
    });

    // 8 (disc) + 4 (epoch) + 32 (root) + 32 (cidHash) + 4 (leafCount) = 80 bytes
    expect(recordIx.data.length).toBe(80);
    expect(recordIx.data.subarray(0, 8)).toEqual(anchorDisc("record_reputation_snapshot"));
    expect(recordIx.data.readUInt32LE(8)).toBe(epochYyyymmdd);
    expect(recordIx.data.readUInt32LE(76)).toBe(42);
    expect(recordIx.keys.map((k) => [k.pubkey.toBase58(), k.isSigner, k.isWritable])).toEqual([
      [configPda.toBase58(), false, false],
      [admin.toBase58(), true, true],
      [expectedSnapshotPda.toBase58(), false, true],
      [SystemProgram.programId.toBase58(), false, false],
    ]);

    const userProfilePda = findUserProfilePda(programId, configPda, owner);
    const leafBytes = encodeReputationLeafV1({
      epochYyyymmdd,
      wallet: owner.toBase58(),
      karma: BigInt(500),
      reputationMicroUsdc: BigInt(25_000_000),
      commentCount: 120,
      upvotesReceived: 300,
      downvotesReceived: 4,
      streakDays: 9,
      humanityVerified: true,
    });
    const proof = [new Uint8Array(32).fill(0x11), new Uint8Array(32).fill(0x22)];

    const syncIx = buildSyncUserProfileFromSnapshotInstruction({
      programId,
      configPda,
      userProfilePda,
      epochYyyymmdd,
      leafBytes,
      leafIndex: 3,
      merkleProof: proof,
    });

    // 8 (disc) + 4 (epoch) + 77 (leaf) + 4 (leafIndex) + 4 (vecLen) + 64 (2*32) = 161 bytes
    expect(syncIx.data.length).toBe(97 + 32 * proof.length);
    expect(syncIx.data.subarray(0, 8)).toEqual(
      ixDiscriminator("sync_user_profile_from_snapshot"),
    );
    expect(syncIx.data.readUInt32LE(8)).toBe(epochYyyymmdd);
    expect(syncIx.data.readUInt32LE(89)).toBe(3);
    expect(syncIx.data.readUInt32LE(93)).toBe(2);
    // Permissionless: [config, reputation_snapshot, user_profile (mut)]
    expect(syncIx.keys.map((k) => [k.pubkey.toBase58(), k.isSigner, k.isWritable])).toEqual([
      [configPda.toBase58(), false, false],
      [expectedSnapshotPda.toBase58(), false, false],
      [userProfilePda.toBase58(), false, true],
    ]);
  });

  it("builds usdc-prize-splitter snapshot PDAs and all 4 instructions matching Rust ABI", () => {
    const programId = new PublicKey("DtrDjzhjvxR3kRj5b9ss8xZ5YGSJxvzUBuQ7ffQBRJhB");
    const poolPda = Keypair.generate().publicKey;
    const authority = Keypair.generate().publicKey;
    const reserveAuthority = Keypair.generate().publicKey;
    const reserveVault = Keypair.generate().publicKey;
    const splitterVault = Keypair.generate().publicKey;
    const winner1 = Keypair.generate().publicKey;
    const winner2 = Keypair.generate().publicKey;
    const epochYyyymmdd = 20261226;
    const prevEpochYyyymmdd = 20261225;

    const snapshotStatePda = deriveSnapshotStatePda(programId, poolPda);
    const [expectedStatePda] = PublicKey.findProgramAddressSync(
      [Buffer.from("snapshot_state"), poolPda.toBuffer()],
      programId,
    );
    expect(snapshotStatePda.toBase58()).toBe(expectedStatePda.toBase58());

    const snapshotEpochPda = deriveReputationSnapshotEpochPda(
      programId,
      poolPda,
      epochYyyymmdd,
    );
    const prevSnapshotEpochPda = deriveReputationSnapshotEpochPda(
      programId,
      poolPda,
      prevEpochYyyymmdd,
    );
    const governancePda = derivePoolGovernancePda(programId, poolPda);

    // 1. record_reputation_snapshot (80 bytes, 6 accounts)
    const recIx = buildRecordSplitterReputationSnapshotInstruction({
      programId,
      authority,
      poolPda,
      epochYyyymmdd,
      reputationRoot: "ab".repeat(32),
      manifestCidHash: "cd".repeat(32),
      leafCount: 150,
    });
    expect(recIx.data.length).toBe(80);
    expect(recIx.data.subarray(0, 8)).toEqual(anchorDisc("record_reputation_snapshot"));
    expect(recIx.keys.map((k) => [k.pubkey.toBase58(), k.isSigner, k.isWritable])).toEqual([
      [authority.toBase58(), true, true],
      [poolPda.toBase58(), false, false],
      [snapshotStatePda.toBase58(), false, true],
      [governancePda.toBase58(), false, false],
      [snapshotEpochPda.toBase58(), false, true],
      [SystemProgram.programId.toBase58(), false, false],
    ]);

    // 2. clear_previous_snapshot_shares_chunk (14 bytes, 4 fixed + 4 remaining)
    const clearIx = buildClearPreviousSnapshotSharesChunkInstruction({
      programId,
      poolPda,
      splitterVault,
      prevEpochYyyymmdd,
      startIdx: 0,
      winnerWallets: [winner1, winner2],
    });
    expect(clearIx.data.length).toBe(14);
    expect(clearIx.data.subarray(0, 8)).toEqual(
      anchorDisc("clear_previous_snapshot_shares_chunk"),
    );
    expect(clearIx.data.readUInt32LE(8)).toBe(prevEpochYyyymmdd);
    expect(clearIx.data.readUInt8(12)).toBe(0);
    expect(clearIx.data.readUInt8(13)).toBe(2);
    expect(clearIx.keys.length).toBe(4 + 4);
    expect(clearIx.keys[2].pubkey.toBase58()).toBe(prevSnapshotEpochPda.toBase58());
    expect(clearIx.keys[4].pubkey.toBase58()).toBe(winner1.toBase58());
    expect(clearIx.keys[5].isWritable).toBe(true);

    // 3. apply_snapshot_winners_chunk (7 fixed + 4 remaining)
    const leaf1 = encodeReputationLeafV1({
      epochYyyymmdd,
      wallet: winner1.toBase58(),
      karma: BigInt(100),
      reputationMicroUsdc: BigInt(5_000_000),
      commentCount: 10,
      upvotesReceived: 20,
      downvotesReceived: 1,
      streakDays: 3,
    });
    const leaf2 = encodeReputationLeafV1({
      epochYyyymmdd,
      wallet: winner2.toBase58(),
      karma: BigInt(200),
      reputationMicroUsdc: BigInt(10_000_000),
      commentCount: 15,
      upvotesReceived: 30,
      downvotesReceived: 2,
      streakDays: 5,
    });
    const applyIx = buildApplySnapshotWinnersChunkInstruction({
      programId,
      payer: authority,
      poolPda,
      prevSnapshotEpochPda,
      splitterVault,
      epochYyyymmdd,
      proofs: [
        {
          walletAddress: winner1.toBase58(),
          leafBytes: leaf1,
          leafIndex: 0,
          merkleProof: ["11".repeat(32)],
        },
        {
          walletAddress: winner2.toBase58(),
          leafBytes: leaf2,
          leafIndex: 1,
          merkleProof: ["22".repeat(32), "33".repeat(32)],
        },
      ],
    });
    // 8 + 4 + 4 + (77+4+4+32) + (77+4+4+64) = 16 + 117 + 149 = 282
    expect(applyIx.data.length).toBe(282);
    expect(applyIx.data.subarray(0, 8)).toEqual(anchorDisc("apply_snapshot_winners_chunk"));
    expect(applyIx.keys.length).toBe(7 + 4);
    expect(applyIx.keys[0]).toEqual({
      pubkey: authority,
      isSigner: true,
      isWritable: true,
    });
    expect(applyIx.keys[3]).toEqual({
      pubkey: snapshotEpochPda,
      isSigner: false,
      isWritable: true,
    });

    // 4. drip_daily_from_snapshot (12 bytes, 8 accounts)
    const dripIx = buildDripDailyFromSnapshotInstruction({
      programId,
      poolPda,
      prevSnapshotEpochPda,
      reserveAuthority,
      reserveVault,
      splitterVault,
      epochYyyymmdd,
    });
    expect(dripIx.data.length).toBe(12);
    expect(dripIx.data.subarray(0, 8)).toEqual(anchorDisc("drip_daily_from_snapshot"));
    expect(dripIx.data.readUInt32LE(8)).toBe(epochYyyymmdd);
    expect(dripIx.keys.map((k) => [k.pubkey.toBase58(), k.isSigner, k.isWritable])).toEqual([
      [poolPda.toBase58(), false, true],
      [snapshotStatePda.toBase58(), false, false],
      [snapshotEpochPda.toBase58(), false, true],
      [prevSnapshotEpochPda.toBase58(), false, false],
      [reserveAuthority.toBase58(), false, false],
      [reserveVault.toBase58(), false, true],
      [splitterVault.toBase58(), false, true],
      [TOKEN_PROGRAM_ID.toBase58(), false, false],
    ]);
  });
});

describe("createAndAnchorReputationSnapshot end-to-end aggregation & anchoring", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.clearAllMocks();
    process.env = { ...originalEnv };
    delete process.env.REPUTATION_PDA_SYNC_ENABLED;
    delete process.env.TOPNEWS_SNAPSHOT_FEED_SECRET;
    delete process.env.L2_RANKING_SYNC_SECRET;
    delete process.env.CRON_SECRET;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.env = { ...originalEnv };
  });

  it("merges CP + TopNews wallets, applies OG69 boost, sorts by 32-byte wallet, anchors <=566B memo, and verifies proofs", async () => {
    const w1 = Keypair.generate().publicKey.toBase58();
    const w2 = Keypair.generate().publicKey.toBase58();
    process.env.TOPNEWS_API_URL = "https://topnews.test";
    process.env.TOPNEWS_SNAPSHOT_FEED_SECRET = "super-secret-snapshot-feed-token-1234";

    mockPrisma.reputationSnapshot.findUnique.mockResolvedValueOnce(null);
    mockPrisma.user.findMany.mockResolvedValueOnce([
      {
        id: "u1",
        username: "alice",
        walletAddress: w1,
        ethWalletAddress: null,
        karma: 20,
        protocolReputationScore: 15,
        reputationMicroUsdc: BigInt(5_000_000),
        humanityVerified: false,
        humanityExpiresAt: null,
        gitcoinVerified: false,
        gitcoinExpiresAt: null,
        og69Verified: true,
      },
    ]);
    mockPrisma.comment.groupBy.mockResolvedValueOnce([
      { userId: "u1", _count: { _all: 10 }, _sum: { score: 25 } },
    ]);
    mockPrisma.meme.groupBy.mockResolvedValueOnce([]);
    mockPrisma.protocolComment.groupBy
      .mockResolvedValueOnce([
        { userId: "u1", _count: { _all: 5 }, _sum: { upvotes: 12, downvotes: 1 } },
      ])
      .mockResolvedValueOnce([]);
    mockStreak.computeUserStreaksBatch.mockResolvedValueOnce(
      new Map([
        [
          "u1",
          { currentStreak: 4, longestStreak: 10, activeToday: true, activeDaysTotal: 15 },
        ],
      ]),
    );

    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        entries: [
          {
            walletAddress: w1,
            username: "alice_tn",
            karma: 100,
            reputationMicroUsdc: "100001000000", // $100,001 (less than CP $100,005)
            commentCount: 120,
            upvotesReceived: 50,
            humanityVerified: true,
            gitcoinVerified: false,
            og69Verified: true,
            streakDays: 8,
          },
          {
            walletAddress: w2,
            username: "bob_tn",
            karma: 50,
            reputationMicroUsdc: "2000000",
            commentCount: 110,
            upvotesReceived: 10,
            humanityVerified: false,
            gitcoinVerified: false,
            og69Verified: false,
            streakDays: 2,
          },
        ],
      }),
    } as Response);

    mockIpfs.pinJsonObject.mockResolvedValueOnce({
      cid: "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
      cidHash: "e".repeat(64),
      uri: "ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
    });
    mockArweave.uploadJsonToArweave.mockResolvedValueOnce({
      arweaveTxId: "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCdE",
      url: "https://arweave.net/AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCdE",
      byteLength: 1024,
    });
    mockCommitter.anchorSolanaMemo.mockResolvedValueOnce({
      sig: "5MockSolanaSig1111111111111111111111111111111",
      slot: 310_000_000,
    });

    const persistedEntries: Array<Record<string, unknown>> = [];
    mockPrisma.$transaction.mockImplementation(
      async (fn: (tx: typeof mockPrisma) => Promise<unknown>) => {
        const tx = {
          ...mockPrisma,
          reputationSnapshot: {
            ...mockPrisma.reputationSnapshot,
            create: vi.fn(async ({ data }) => ({
              id: "snap_1",
              ...data,
              createdAt: new Date("2026-12-26T07:55:00Z"),
            })),
          },
          reputationSnapshotEntry: {
            ...mockPrisma.reputationSnapshotEntry,
            createMany: vi.fn(async ({ data }) => {
              persistedEntries.push(...data);
              return { count: data.length };
            }),
          },
        };
        return fn(tx as unknown as typeof mockPrisma);
      },
    );

    const summary = await createAndAnchorReputationSnapshot("2026-12-26");

    expect(summary.status).toBe("anchored");
    expect(summary.leafCount).toBe(2);
    expect(summary.epochYyyymmdd).toBe(20261226);
    expect(summary.solanaTxSig).toBe("5MockSolanaSig1111111111111111111111111111111");

    // Verify SPL Memo v2 payload fits well under 566 bytes
    const memoStr = mockCommitter.anchorSolanaMemo.mock.calls[0][0] as string;
    expect(Buffer.byteLength(memoStr, "utf8")).toBeLessThanOrEqual(566);
    const memoParsed = JSON.parse(memoStr);
    expect(memoParsed).toMatchObject({
      p: "cp",
      v: 1,
      t: "rep",
      e: "2026-12-26",
      r: summary.reputationRoot,
      n: 2,
    });

    // Verify canonical 32-byte wallet ascending sort & merged metrics
    expect(persistedEntries.length).toBe(2);
    const b0 = base58ToBytes32(String(persistedEntries[0].walletAddress));
    const b1 = base58ToBytes32(String(persistedEntries[1].walletAddress));
    expect(compareBytes32Lex(b0, b1)).toBeLessThan(0);

    const alice = persistedEntries.find((e) => e.walletAddress === w1)!;
    const bob = persistedEntries.find((e) => e.walletAddress === w2)!;

    // Alice: karma = 20 + 15 + 100 = 135; repMicro = max(5M + 100B OG69, 100.001B) = 100_005_000_000n
    expect(alice.karma).toBe(BigInt(135));
    expect(alice.reputationMicroUsdc).toBe(BigInt("100005000000"));
    expect(alice.commentCount).toBe(120);
    expect(alice.streakDays).toBe(8);
    expect(alice.humanityVerified).toBe(true);
    expect(alice.og69Verified).toBe(true);
    expect(alice.pohEligible).toBe(true);

    // Bob: 110 comments unverified -> pohEligible = false
    expect(bob.commentCount).toBe(110);
    expect(bob.pohEligible).toBe(false);

    // Persisted entries omit bulky Merkle proofs (computed on-demand to avoid ~75-90 GB/yr bloat)
    // and every entry's on-demand proof MUST pass isomorphic WebCrypto Merkle verification.
    mockPrisma.reputationSnapshotEntry.findMany.mockImplementation(async () =>
      persistedEntries.map((e) => ({
        leafIndex: Number(e.leafIndex),
        leafHash: String(e.leafHash),
      })),
    );
    for (const entry of persistedEntries) {
      expect(entry.merkleProof).toEqual([]);
      const onDemandProof = await resolveSnapshotEntryMerkleProof({
        snapshotId: "snap_1",
        leafIndex: Number(entry.leafIndex),
        leafHash: String(entry.leafHash),
        storedProof: entry.merkleProof,
        expectedRoot: summary.reputationRoot,
        leafCount: summary.leafCount,
      });
      const check = await verifyReputationLeafProofAsync(
        String(entry.leafHex),
        Number(entry.leafIndex),
        onDemandProof,
        summary.reputationRoot,
      );
      expect(check.valid).toBe(true);
      expect(check.leafHashHex).toBe(entry.leafHash);
    }
  });

  it("H-10: enforces >=24-char secret priority, 20s timeout, and structured error alerts on TopNews feed failures", async () => {
    expect(MIN_SNAPSHOT_FEED_SECRET_LENGTH).toBe(24);
    expect(TOPNEWS_FEED_TIMEOUT_MS).toBe(20_000);

    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    // 1. Unconfigured returns null without emitting an error alert
    delete process.env.TOPNEWS_SNAPSHOT_FEED_SECRET;
    delete process.env.L2_RANKING_SYNC_SECRET;
    delete process.env.CRON_SECRET;
    expect(resolveTopNewsFeedConfig()).toBeNull();
    expect(errSpy).not.toHaveBeenCalled();

    // 2. Short (<24-char) TOPNEWS_SNAPSHOT_FEED_SECRET is skipped instead of short-circuiting,
    //    selecting valid >=24-char L2_RANKING_SYNC_SECRET
    const validL2 = "l".repeat(28);
    const validCron = "c".repeat(28);
    const validFeed = "f".repeat(28);
    process.env.TOPNEWS_API_URL = "https://topnews.test/";
    process.env.TOPNEWS_SNAPSHOT_FEED_SECRET = "s".repeat(16);
    process.env.L2_RANKING_SYNC_SECRET = validL2;
    process.env.CRON_SECRET = validCron;
    expect(resolveTopNewsFeedConfig()).toEqual({
      url: "https://topnews.test/pools/reputation-snapshot-feed",
      secret: validL2,
      secretSource: "L2_RANKING_SYNC_SECRET",
    });

    // 3. Dedicated TOPNEWS_SNAPSHOT_FEED_SECRET (>=24 chars) takes top priority
    process.env.TOPNEWS_SNAPSHOT_FEED_SECRET = validFeed;
    expect(resolveTopNewsFeedConfig()).toEqual({
      url: "https://topnews.test/pools/reputation-snapshot-feed",
      secret: validFeed,
      secretSource: "TOPNEWS_SNAPSHOT_FEED_SECRET",
    });

    // 4. Short L2_RANKING_SYNC_SECRET is rejected with structured alert and does NOT fall back to CRON_SECRET (H-V4-29)
    delete process.env.TOPNEWS_SNAPSHOT_FEED_SECRET;
    process.env.L2_RANKING_SYNC_SECRET = "x".repeat(23);
    expect(resolveTopNewsFeedConfig()).toBeNull();
    expect(errSpy).toHaveBeenCalledTimes(1);
    const misconfigLog = JSON.parse(String(errSpy.mock.calls[0][1]));
    expect(misconfigLog).toMatchObject({
      alert: "topnews_snapshot_feed_misconfigured",
      reason: "secret_too_short",
      minLength: 24,
      skippedVars: ["L2_RANKING_SYNC_SECRET"],
    });
    expect(JSON.stringify(errSpy.mock.calls[0])).not.toContain("x".repeat(23));

    // 5. CRON_SECRET alone (even >=24 chars) is NEVER transmitted outbound to TopNews (H-V4-29)
    errSpy.mockClear();
    delete process.env.L2_RANKING_SYNC_SECRET;
    process.env.CRON_SECRET = validCron;
    expect(resolveTopNewsFeedConfig()).toBeNull();
    expect(errSpy).not.toHaveBeenCalled();

    // 6. Non-2xx response from TopNews feed logs structured console.error alert and fails open
    errSpy.mockClear();
    const w1 = Keypair.generate().publicKey.toBase58();
    process.env.TOPNEWS_SNAPSHOT_FEED_SECRET = "dedicated-feed-secret-24-chars-ok";
    mockPrisma.reputationSnapshot.findUnique.mockResolvedValueOnce(null);
    mockPrisma.user.findMany.mockResolvedValueOnce([
      {
        id: "u1",
        username: "alice",
        walletAddress: w1,
        ethWalletAddress: null,
        karma: 5,
        protocolReputationScore: 1,
        reputationMicroUsdc: BigInt(0),
        humanityVerified: false,
        humanityExpiresAt: null,
        gitcoinVerified: false,
        gitcoinExpiresAt: null,
        og69Verified: false,
      },
    ]);
    mockPrisma.comment.groupBy.mockResolvedValueOnce([]);
    mockPrisma.meme.groupBy.mockResolvedValueOnce([]);
    mockPrisma.protocolComment.groupBy
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    mockStreak.computeUserStreaksBatch.mockResolvedValueOnce(new Map());
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce({
      ok: false,
      status: 503,
    } as Response);
    mockIpfs.pinJsonObject.mockResolvedValueOnce({
      cid: "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
      cidHash: "e".repeat(64),
      uri: "ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
    });
    mockArweave.uploadJsonToArweave.mockResolvedValueOnce(null);
    mockCommitter.anchorSolanaMemo.mockResolvedValueOnce({
      sig: "5MockSolanaSig2222222222222222222222222222222",
      slot: 310_000_001,
    });
    mockPrisma.$transaction.mockImplementation(
      async (fn: (tx: typeof mockPrisma) => Promise<unknown>) => {
        const tx = {
          ...mockPrisma,
          reputationSnapshot: {
            ...mockPrisma.reputationSnapshot,
            create: vi.fn(async ({ data }) => ({
              id: "snap_2",
              ...data,
              createdAt: new Date("2026-12-26T07:55:00Z"),
            })),
          },
          reputationSnapshotEntry: {
            ...mockPrisma.reputationSnapshotEntry,
            createMany: vi.fn(async ({ data }) => ({ count: data.length })),
          },
        };
        return fn(tx as unknown as typeof mockPrisma);
      },
    );

    const summaryNon2xx = await createAndAnchorReputationSnapshot("2026-12-26");
    expect(summaryNon2xx.leafCount).toBe(1);
    expect(errSpy).toHaveBeenCalledTimes(1);
    const non2xxLog = JSON.parse(String(errSpy.mock.calls[0][1]));
    expect(non2xxLog).toMatchObject({
      alert: "topnews_snapshot_feed_failed",
      reason: "non_2xx_response",
      status: 503,
      secretSource: "TOPNEWS_SNAPSHOT_FEED_SECRET",
      timeoutMs: 20_000,
    });

    // 7. Fetch AbortError (timeout) logs structured console.error alert with reason "timeout" and fails open
    errSpy.mockClear();
    mockPrisma.reputationSnapshot.findUnique.mockResolvedValueOnce(null);
    mockPrisma.user.findMany.mockResolvedValueOnce([
      {
        id: "u1",
        username: "alice",
        walletAddress: w1,
        ethWalletAddress: null,
        karma: 5,
        protocolReputationScore: 1,
        reputationMicroUsdc: BigInt(0),
        humanityVerified: false,
        humanityExpiresAt: null,
        gitcoinVerified: false,
        gitcoinExpiresAt: null,
        og69Verified: false,
      },
    ]);
    mockPrisma.comment.groupBy.mockResolvedValueOnce([]);
    mockPrisma.meme.groupBy.mockResolvedValueOnce([]);
    mockPrisma.protocolComment.groupBy
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    mockStreak.computeUserStreaksBatch.mockResolvedValueOnce(new Map());
    const abortErr = new Error("The operation was aborted");
    abortErr.name = "AbortError";
    vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(abortErr);
    mockIpfs.pinJsonObject.mockResolvedValueOnce({
      cid: "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
      cidHash: "e".repeat(64),
      uri: "ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
    });
    mockArweave.uploadJsonToArweave.mockResolvedValueOnce(null);
    mockCommitter.anchorSolanaMemo.mockResolvedValueOnce({
      sig: "5MockSolanaSig3333333333333333333333333333333",
      slot: 310_000_002,
    });
    mockPrisma.$transaction.mockImplementation(
      async (fn: (tx: typeof mockPrisma) => Promise<unknown>) => {
        const tx = {
          ...mockPrisma,
          reputationSnapshot: {
            ...mockPrisma.reputationSnapshot,
            create: vi.fn(async ({ data }) => ({
              id: "snap_3",
              ...data,
              createdAt: new Date("2026-12-26T07:55:00Z"),
            })),
          },
          reputationSnapshotEntry: {
            ...mockPrisma.reputationSnapshotEntry,
            createMany: vi.fn(async ({ data }) => ({ count: data.length })),
          },
        };
        return fn(tx as unknown as typeof mockPrisma);
      },
    );

    const summaryTimeout = await createAndAnchorReputationSnapshot("2026-12-26");
    expect(summaryTimeout.leafCount).toBe(1);
    expect(errSpy).toHaveBeenCalledTimes(1);
    const timeoutLog = JSON.parse(String(errSpy.mock.calls[0][1]));
    expect(timeoutLog).toMatchObject({
      alert: "topnews_snapshot_feed_failed",
      reason: "timeout",
      secretSource: "TOPNEWS_SNAPSHOT_FEED_SECRET",
      timeoutMs: 20_000,
    });
  });
});
