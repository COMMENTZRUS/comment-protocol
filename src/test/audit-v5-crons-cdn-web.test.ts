import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";
import { Keypair } from "@solana/web3.js";
import { buildRfc6962MerkleTree, rfc6962LeafHash } from "@ftdp/da-anchor";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const afterCallbacks = vi.hoisted(() => [] as Array<() => void | Promise<void>>);

vi.mock("next/server", async () => {
  const actual = await vi.importActual<typeof import("next/server")>("next/server");
  return {
    ...actual,
    after: vi.fn((cb: () => void | Promise<void>) => {
      afterCallbacks.push(cb);
    }),
  };
});

const mockRedis = vi.hoisted(() => ({
  set: vi.fn(),
  del: vi.fn(),
  eval: vi.fn(),
  get: vi.fn(),
  mget: vi.fn(),
}));

const mockRedisModule = vi.hoisted(() => ({
  getRedis: vi.fn(() => null as typeof mockRedis | null),
}));

const mockPrisma = vi.hoisted(() => ({
  user: {
    findMany: vi.fn(),
    findUnique: vi.fn(),
    update: vi.fn(),
  },
  comment: {
    groupBy: vi.fn(),
    findMany: vi.fn(),
  },
  meme: {
    groupBy: vi.fn(),
  },
  protocolComment: {
    groupBy: vi.fn(),
    findMany: vi.fn(),
  },
  protocolCommentVote: {
    findMany: vi.fn(),
  },
  protocolIpfsBlob: {
    findUnique: vi.fn(),
  },
  protocolBatch: {
    findMany: vi.fn(async () => []),
  },
  protocolActionBatch: {
    findMany: vi.fn(async () => []),
  },
  reputationSnapshot: {
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    deleteMany: vi.fn(),
  },
  reputationSnapshotEntry: {
    createMany: vi.fn(),
    findFirst: vi.fn(),
    findMany: vi.fn(),
    count: vi.fn(),
  },
  prizePool: {
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    findMany: vi.fn(),
    count: vi.fn(),
    update: vi.fn(),
  },
  prizePoolDistribution: {
    findUnique: vi.fn(),
    findMany: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    count: vi.fn(),
  },
  prizePoolEarning: {
    createMany: vi.fn(),
    groupBy: vi.fn(),
  },
  domain: {
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    findMany: vi.fn(),
    count: vi.fn(),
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
  fetchJsonFromArweaveDetailed: vi.fn(async () => ({ status: "not_found" })),
  fetchWithSafeGatewayRedirects: vi.fn(async () => null),
}));

const mockStreak = vi.hoisted(() => ({
  computeUserStreaksBatch: vi.fn(async () => new Map()),
}));

const mockAuth = vi.hoisted(() => ({
  getAuthedDbUser: vi.fn(),
  getAuthedPrivyUser: vi.fn(),
  isExtensionBearerRejected: vi.fn(() => false),
  extensionBearerRejectedResponse: vi.fn(),
}));

const mockBadges = vi.hoisted(() => ({
  computeUserBadges: vi.fn(async () => ({
    badges: [],
    totalComments: 0,
    humanityVerified: false,
    gitcoinVerified: false,
    humanityConfigured: false,
    gitcoinConfigured: false,
    humanityVerifiedAt: null,
    gitcoinScore: null,
    gitcoinVerifiedAt: null,
    og69Verified: false,
    twitterConnected: false,
    twitterUsername: null,
    streakDays: 0,
    reputationUsdc: 0,
  })),
  getEarnedBadges: vi.fn(() => []),
  invalidateUserBadgeCacheAsync: vi.fn(async () => {}),
  toEarnedEmojiBadges: vi.fn(() => []),
  computeAuthorBadgeSummariesBatch: vi.fn(async () => new Map()),
}));

const mockRateLimit = vi.hoisted(() => ({
  checkRateLimit: vi.fn(async () => ({ allowed: true, retryAfterSeconds: 0 })),
  getClientIp: vi.fn(() => "127.0.0.1"),
  rateLimitResponse: vi.fn((retryAfter: number, headers?: HeadersInit) =>
    new Response(JSON.stringify({ error: "Rate limited" }), {
      status: 429,
      headers: { "Retry-After": String(retryAfter), ...(headers as Record<string, string>) },
    }),
  ),
}));

const mockIntelligence = vi.hoisted(() => ({
  getTargetIntelligence: vi.fn(async () => ({
    summary: "ok",
    verifiedHumanCount: 3,
    commentCount: 5,
  })),
}));

const mockProtocolService = vi.hoisted(() => ({
  getThreadByTargetHash: vi.fn(async () => []),
}));

const mockReputation = vi.hoisted(() => ({
  getReputationPassport: vi.fn(),
  sanitizePublicReputationPassport: vi.fn((p: Record<string, unknown>) => ({
    wallet: p.wallet,
    username: p.username,
  })),
  verifyL2SyncBearer: vi.fn(() => false),
}));

const mockRisc0 = vi.hoisted(() => ({
  isRisc0ProverConfigured: vi.fn(() => false),
  buildPoolTallyWitness: vi.fn(async () => null),
  proveDailyTallyViaRailway: vi.fn(async () => null),
}));

vi.mock("@/lib/redis", () => mockRedisModule);
vi.mock("@/lib/prisma", () => ({ prisma: mockPrisma }));
vi.mock("@/lib/protocol/committer", () => mockCommitter);
vi.mock("@/lib/protocol/ipfs", () => mockIpfs);
vi.mock("@/lib/protocol/arweave", () => mockArweave);
vi.mock("@/lib/streak", () => mockStreak);
vi.mock("@/lib/auth-user", () => mockAuth);
vi.mock("@/lib/badges", () => mockBadges);
vi.mock("@/lib/rate-limit", () => mockRateLimit);
vi.mock("@/lib/protocol/intelligence", () => mockIntelligence);
vi.mock("@/lib/protocol/service", () => mockProtocolService);
vi.mock("@/lib/protocol/reputation", () => mockReputation);
vi.mock("@/lib/protocol/risc0-prover", () => mockRisc0);

import {
  SNAPSHOT_LEASE_KEY_PREFIX,
  SNAPSHOT_PROOF_CACHE_MAX_ENTRIES,
  SNAPSHOT_PROOF_MAX_CONCURRENT_BUILDS,
  SnapshotInProgressError,
  SnapshotProofBusyError,
  clearSnapshotProofCache,
  createAndAnchorReputationSnapshot,
  getSnapshotProofCacheStats,
  resolveSnapshotEntryMerkleProof,
} from "@/lib/protocol/reputation-snapshot";
import {
  bytesToHex,
  encodeReputationLeafV1,
  verifyReputationLeafProofAsync,
} from "@/lib/protocol/reputation-leaf";
import { GET as cronReputationSnapshot } from "@/app/api/cron/reputation-snapshot/route";
import { POST as cronDistributePools } from "@/app/api/cron/distribute-pools/route";
import {
  MIN_POOL_LOOP_REMAINING_MS,
  distributeAllEligiblePools,
} from "@/lib/prize-pools/service";
import { GET as getDomainsRoute } from "@/app/api/domains/route";
import { GET as getPoolsRoute } from "@/app/api/pools/route";
import { GET as getReputationRoute } from "@/app/api/v1/reputation/[wallet]/route";
import { GET as getReputationProofRoute } from "@/app/api/v1/reputation/[wallet]/proof/route";
import { GET as getLatestSnapshotRoute } from "@/app/api/v1/reputation/snapshots/latest/route";
import { GET as getIntelligenceRoute } from "@/app/api/v1/target/[targetHash]/intelligence/route";
import { GET as getTrustUrlRoute } from "@/app/api/v1/trust/url/route";
import { GET as getThreadRoute } from "@/app/api/v1/thread/[targetHash]/route";
import { GET as getViewerVotesRoute } from "@/app/api/v1/thread/[targetHash]/viewer-votes/route";
import { GET as getDomainSummaryRoute } from "@/app/api/v1/domain/[hostname]/summary/route";
import {
  GET as getMeRoute,
  OPTIONS as optionsMeRoute,
  PATCH as patchMeRoute,
} from "@/app/api/me/route";
import {
  buildValidatedFtdpInitConfig,
  validateFtdpSnippetSri,
} from "@/components/ftdp-compliance-script";
import { buildContentSecurityPolicy } from "@/middleware";
import * as repWorker from "../../scripts/worker-reputation-snapshot.mjs";
import * as poolWorker from "../../scripts/worker-distribute-pools.mjs";

const REPO_ROOT = process.cwd();

describe("Audit v5 — Track 2 (Crons, CDN, CORS, Web FTDP, Privacy, Profile)", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.clearAllMocks();
    afterCallbacks.length = 0;
    process.env = { ...originalEnv };
    clearSnapshotProofCache();
    mockRedisModule.getRedis.mockReturnValue(null);
    mockPrisma.comment.groupBy.mockResolvedValue([]);
    mockPrisma.meme.groupBy.mockResolvedValue([]);
    mockPrisma.protocolComment.groupBy.mockResolvedValue([]);
    mockPrisma.protocolBatch.findMany.mockResolvedValue([]);
    mockPrisma.protocolActionBatch.findMany.mockResolvedValue([]);
    mockStreak.computeUserStreaksBatch.mockResolvedValue(new Map());
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.env = { ...originalEnv };
    clearSnapshotProofCache();
  });

  it("C-3: resumes a wedged anchored 'persisting' snapshot from verified pinned manifest even after live DB mutation", async () => {
    const w1 = Keypair.generate().publicKey.toBase58();
    const epochDate = "2026-12-29";
    const epochYyyymmdd = 20261229;
    const leafBytes = encodeReputationLeafV1({
      epochYyyymmdd,
      wallet: w1,
      karma: BigInt(42),
      reputationMicroUsdc: BigInt(1_000_000),
      commentCount: 7,
      upvotesReceived: 12,
      downvotesReceived: 1,
      streakDays: 3,
      humanityVerified: true,
    });
    const leafHex = bytesToHex(leafBytes);
    const leafHashBuf = rfc6962LeafHash(leafBytes);
    const leafHash = leafHashBuf.toString("hex");
    const tree = buildRfc6962MerkleTree([leafHashBuf]);

    const manifestObj = {
      version: 1,
      schema: "reputation_snapshot.v1",
      epochDate,
      epochYyyymmdd,
      reputationRoot: tree.rootHex,
      leafCount: 1,
      entries: [
        {
          leafIndex: 0,
          walletAddress: w1,
          ethWalletAddress: null,
          username: "alice",
          karma: "42",
          protocolReputationScore: 10,
          reputationMicroUsdc: "1000000",
          commentCount: 7,
          upvotesReceived: 12,
          downvotesReceived: 1,
          streakDays: 3,
          humanityVerified: true,
          gitcoinVerified: false,
          og69Verified: false,
          pohEligible: true,
          leafHex,
          leafHash,
        },
      ],
    };

    // Existing row is stale (>15m old), anchored on-chain, and stuck in "persisting"
    mockPrisma.reputationSnapshot.findUnique.mockResolvedValueOnce({
      id: "snap_wedged",
      epochDate,
      epochYyyymmdd,
      reputationRoot: tree.rootHex,
      leafCount: 1,
      totalKarma: BigInt(42),
      totalReputationMicroUsdc: BigInt(1_000_000),
      manifestCid: "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
      manifestCidHash: "f".repeat(64),
      arweaveTxId: null,
      solanaTxSig: "5AnchoredSig111111111111111111111111111111111",
      solanaSlot: BigInt(330_000_000),
      onChainSnapshotPda: null,
      status: "persisting",
      createdAt: new Date(Date.now() - 20 * 60_000),
    });

    mockPrisma.protocolIpfsBlob.findUnique.mockResolvedValueOnce({
      cid: "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
      json: JSON.stringify(manifestObj),
    });

    let insertedRows: Array<Record<string, unknown>> = [];
    mockPrisma.$transaction.mockImplementation(async (fn: (tx: typeof mockPrisma) => Promise<unknown>) =>
      fn({
        ...mockPrisma,
        reputationSnapshotEntry: {
          ...mockPrisma.reputationSnapshotEntry,
          createMany: vi.fn(async ({ data, skipDuplicates }) => {
            expect(skipDuplicates).toBe(true);
            insertedRows = data;
            return { count: data.length };
          }),
        },
      } as unknown as typeof mockPrisma),
    );
    mockPrisma.reputationSnapshotEntry.count.mockResolvedValueOnce(1);
    mockPrisma.reputationSnapshot.update.mockImplementationOnce(async ({ data }) => ({
      id: "snap_wedged",
      epochDate,
      epochYyyymmdd,
      reputationRoot: tree.rootHex,
      leafCount: 1,
      totalKarma: BigInt(42),
      totalReputationMicroUsdc: BigInt(1_000_000),
      manifestCid: "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
      manifestCidHash: "f".repeat(64),
      arweaveTxId: null,
      solanaTxSig: data.solanaTxSig,
      solanaSlot: data.solanaSlot,
      onChainSnapshotPda: data.onChainSnapshotPda,
      status: data.status,
      createdAt: new Date(Date.now() - 20 * 60_000),
    }));

    const summary = await createAndAnchorReputationSnapshot(epochDate);

    expect(summary.status).toBe("anchored");
    expect(insertedRows).toHaveLength(1);
    expect(insertedRows[0].walletAddress).toBe(w1);
    // Live user table was NEVER queried and Solana was NOT re-anchored
    expect(mockPrisma.user.findMany).not.toHaveBeenCalled();
    expect(mockCommitter.anchorSolanaMemo).not.toHaveBeenCalled();
    expect(mockPrisma.reputationSnapshotEntry.count).toHaveBeenCalledWith({
      where: { snapshotId: "snap_wedged" },
    });
  });

  it("C-3 & H-6 & H-7 & H-9 & M-6: fresh snapshot persists entries BEFORE anchoring, uses id>gt pagination, queries unlinked comments for TopNews-only wallets, passes rawFileUpload+90s timeout, and derives status strictly from anchored pointers", async () => {
    const wCp = Keypair.generate().publicKey.toBase58();
    const wTnOnly = Keypair.generate().publicKey.toBase58();
    process.env.TOPNEWS_API_URL = "https://topnews.test";
    process.env.TOPNEWS_SNAPSHOT_FEED_SECRET = "dedicated-feed-secret-24-chars-ok";

    mockRedisModule.getRedis.mockReturnValue(mockRedis);
    mockRedis.set.mockResolvedValueOnce("OK");
    mockRedis.eval.mockResolvedValueOnce(1);

    mockPrisma.reputationSnapshot.findUnique.mockResolvedValue(null);
    mockPrisma.user.findMany.mockResolvedValueOnce([
      {
        id: "u_cp_1",
        username: "cp_user",
        walletAddress: wCp,
        ethWalletAddress: null,
        karma: 10,
        protocolReputationScore: 5,
        reputationMicroUsdc: BigInt(0),
        humanityVerified: false,
        humanityExpiresAt: null,
        gitcoinVerified: false,
        gitcoinExpiresAt: null,
        og69Verified: false,
      },
    ]);

    // TopNews feed returns TopNews-only wallet with 0 comments reported by TopNews
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        entries: [
          {
            walletAddress: wTnOnly,
            username: "tn_only",
            karma: 5,
            reputationMicroUsdc: "0",
            commentCount: 0,
            upvotesReceived: 0,
          },
        ],
      }),
    } as Response);

    // 1st protocolComment.groupBy = linked by userId; 2nd = unlinked across ALL wallets (including wTnOnly!)
    mockPrisma.protocolComment.groupBy
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          authorWallet: wTnOnly,
          _count: { _all: 9 },
          _sum: { upvotes: 17, downvotes: 2 },
        },
      ]);

    const callOrder: string[] = [];
    mockIpfs.pinJsonObject.mockImplementationOnce(async (_name, _obj, opts) => {
      callOrder.push("pinIpfs");
      expect(opts).toMatchObject({ timeoutMs: 90_000, rawFileUpload: true });
      return {
        cid: "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
        cidHash: "a".repeat(64),
        uri: "ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
      };
    });
    mockArweave.uploadJsonToArweave.mockResolvedValueOnce(null);
    // Simulate Solana anchor returning null -> finalStatus MUST be "indexed", NEVER "anchored"
    mockCommitter.anchorSolanaMemo.mockImplementationOnce(async () => {
      callOrder.push("anchorSolana");
      return null;
    });

    const persistedEntries: Array<Record<string, unknown>> = [];
    mockPrisma.$transaction.mockImplementation(
      async (fn: (tx: typeof mockPrisma) => Promise<unknown>) =>
        fn({
          ...mockPrisma,
          reputationSnapshot: {
            ...mockPrisma.reputationSnapshot,
            create: vi.fn(async ({ data }) => {
              callOrder.push("createParent");
              expect(data.status).toBe("persisting");
              expect(data.solanaTxSig).toBeNull();
              return { id: "snap_fresh", ...data, createdAt: new Date() };
            }),
          },
          reputationSnapshotEntry: {
            ...mockPrisma.reputationSnapshotEntry,
            createMany: vi.fn(async ({ data }) => {
              callOrder.push("insertEntries");
              persistedEntries.push(...data);
              return { count: data.length };
            }),
          },
        } as unknown as typeof mockPrisma),
    );
    mockPrisma.reputationSnapshotEntry.count.mockImplementationOnce(async () => {
      callOrder.push("verifyCount");
      return 2;
    });
    mockPrisma.reputationSnapshot.update.mockImplementationOnce(async ({ data }) => {
      callOrder.push("finalizeStatus");
      expect(data.status).toBe("indexed");
      return {
        id: "snap_fresh",
        epochDate: "2026-12-29",
        epochYyyymmdd: 20261229,
        reputationRoot: "c".repeat(64),
        leafCount: 2,
        totalKarma: BigInt(20),
        totalReputationMicroUsdc: BigInt(0),
        manifestCid: "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
        manifestCidHash: "a".repeat(64),
        arweaveTxId: null,
        solanaTxSig: data.solanaTxSig,
        solanaSlot: data.solanaSlot,
        onChainSnapshotPda: data.onChainSnapshotPda,
        status: data.status,
        createdAt: new Date(),
      };
    });

    const summary = await createAndAnchorReputationSnapshot("2026-12-29");
    expect(summary.status).toBe("indexed");

    // H-6: Redis SET NX EX 900 lease acquired & released via Lua eval
    expect(mockRedis.set).toHaveBeenCalledWith(
      `${SNAPSHOT_LEASE_KEY_PREFIX}2026-12-29`,
      expect.any(String),
      "EX",
      900,
      "NX",
    );
    expect(mockRedis.eval).toHaveBeenCalledTimes(1);

    // H-7: user.findMany does NOT use cursor/skip
    const findManyArg = mockPrisma.user.findMany.mock.calls[0][0];
    expect(findManyArg.cursor).toBeUndefined();
    expect(findManyArg.skip).toBeUndefined();

    // M-6: unlinked query included BOTH CP wallet and TopNews-only wallet, and metrics merged
    const unlinkedCall = mockPrisma.protocolComment.groupBy.mock.calls[1][0];
    expect(unlinkedCall.where.authorWallet.in).toEqual(expect.arrayContaining([wCp, wTnOnly]));
    const tnEntry = persistedEntries.find((e) => e.walletAddress === wTnOnly)!;
    expect(tnEntry.commentCount).toBe(9);
    expect(tnEntry.upvotesReceived).toBe(17);
    expect(tnEntry.downvotesReceived).toBe(2);

    // C-3: entries persisted & verified BEFORE Solana anchor and final status flip!
    expect(callOrder).toEqual([
      "pinIpfs",
      "createParent",
      "insertEntries",
      "verifyCount",
      "anchorSolana",
      "finalizeStatus",
    ]);
  });

  it("H-6: blocks concurrent snapshot runs via Redis lease AND 15m DB staleness guard, returning 503 Retry-After on cron route", async () => {
    // 1. Redis lease held by another worker -> SnapshotInProgressError
    mockRedisModule.getRedis.mockReturnValue(mockRedis);
    mockRedis.set.mockResolvedValueOnce(null);
    mockPrisma.reputationSnapshot.findUnique.mockResolvedValueOnce(null);
    await expect(createAndAnchorReputationSnapshot("2026-12-29")).rejects.toThrow(
      SnapshotInProgressError,
    );

    // 2. Redis unavailable, DB row is fresh (<15m) "persisting" -> SnapshotInProgressError
    mockRedisModule.getRedis.mockReturnValue(null);
    mockPrisma.reputationSnapshot.findUnique.mockResolvedValueOnce({
      id: "snap_active",
      epochDate: "2026-12-29",
      epochYyyymmdd: 20261229,
      reputationRoot: "a".repeat(64),
      leafCount: 10,
      status: "persisting",
      createdAt: new Date(Date.now() - 2 * 60_000),
    });
    await expect(createAndAnchorReputationSnapshot("2026-12-29")).rejects.toThrow(
      SnapshotInProgressError,
    );

    // 3. Cron route maps SnapshotInProgressError -> HTTP 503 with Retry-After: 30
    process.env.CRON_SECRET = "cron-secret-long-enough-for-prod-1234";
    mockRedisModule.getRedis.mockReturnValue(mockRedis);
    mockRedis.set.mockResolvedValueOnce(null);
    mockPrisma.reputationSnapshot.findUnique.mockResolvedValueOnce(null);

    const res = await cronReputationSnapshot(
      new Request("https://www.commentprotocol.com/api/cron/reputation-snapshot?epochDate=2026-12-29", {
        headers: { Authorization: "Bearer cron-secret-long-enough-for-prod-1234" },
      }),
    );
    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toBe("30");
  });

  it("H-8: flat Uint8Array proof cache caps at 2 LRU entries and semaphore returns HTTP 503 Retry-After: 5 when saturated", async () => {
    expect(SNAPSHOT_PROOF_CACHE_MAX_ENTRIES).toBe(2);
    expect(SNAPSHOT_PROOF_MAX_CONCURRENT_BUILDS).toBe(2);

    const mkSnap = (seed: number) => {
      const leaves = [0, 1, 2].map((i) => {
        const w = Keypair.generate().publicKey.toBase58();
        const bytes = encodeReputationLeafV1({
          epochYyyymmdd: 20261201 + seed,
          wallet: w,
          karma: BigInt(i + seed),
          reputationMicroUsdc: BigInt(0),
          commentCount: 1,
          upvotesReceived: 1,
          downvotesReceived: 0,
          streakDays: 1,
        });
        const hash = rfc6962LeafHash(bytes);
        return { wallet: w, leafHex: bytesToHex(bytes), leafHash: hash.toString("hex"), hash };
      });
      const tree = buildRfc6962MerkleTree(leaves.map((l) => l.hash));
      return { leaves, root: tree.rootHex };
    };

    // Fill 3 distinct snapshots -> LRU evicts oldest, keeping size <= 2
    for (let s = 1; s <= 3; s++) {
      const snap = mkSnap(s);
      mockPrisma.reputationSnapshotEntry.findMany.mockResolvedValueOnce(
        snap.leaves.map((l, idx) => ({ leafIndex: idx, leafHash: l.leafHash })),
      );
      const proof = await resolveSnapshotEntryMerkleProof({
        snapshotId: `snap_lru_${s}`,
        leafIndex: 1,
        leafHash: snap.leaves[1].leafHash,
        storedProof: [],
        expectedRoot: snap.root,
        leafCount: 3,
      });
      const verified = await verifyReputationLeafProofAsync(
        snap.leaves[1].leafHex,
        1,
        proof,
        snap.root,
        3,
      );
      expect(verified.valid).toBe(true);
    }
    expect(getSnapshotProofCacheStats().cacheSize).toBe(2);

    // Saturate max 2 concurrent builds -> 3rd concurrent build throws SnapshotProofBusyError -> 503 Retry-After: 5
    clearSnapshotProofCache();
    let release1!: () => void;
    let release2!: () => void;
    const p1Wait = new Promise<void>((r) => {
      release1 = r;
    });
    const p2Wait = new Promise<void>((r) => {
      release2 = r;
    });

    const sA = mkSnap(10);
    const sB = mkSnap(11);
    const sC = mkSnap(12);

    mockPrisma.reputationSnapshotEntry.findMany
      .mockImplementationOnce(async () => {
        await p1Wait;
        return sA.leaves.map((l, idx) => ({ leafIndex: idx, leafHash: l.leafHash }));
      })
      .mockImplementationOnce(async () => {
        await p2Wait;
        return sB.leaves.map((l, idx) => ({ leafIndex: idx, leafHash: l.leafHash }));
      });

    const build1 = resolveSnapshotEntryMerkleProof({
      snapshotId: "snap_conc_1",
      leafIndex: 0,
      leafHash: sA.leaves[0].leafHash,
      storedProof: [],
      expectedRoot: sA.root,
      leafCount: 3,
    });
    const build2 = resolveSnapshotEntryMerkleProof({
      snapshotId: "snap_conc_2",
      leafIndex: 0,
      leafHash: sB.leaves[0].leafHash,
      storedProof: [],
      expectedRoot: sB.root,
      leafCount: 3,
    });

    // Wait a microtask so both enter active builds
    await Promise.resolve();
    expect(getSnapshotProofCacheStats().activeBuilds).toBe(2);

    // Direct 3rd build throws SnapshotProofBusyError
    await expect(
      resolveSnapshotEntryMerkleProof({
        snapshotId: "snap_conc_3",
        leafIndex: 0,
        leafHash: sC.leaves[0].leafHash,
        storedProof: [],
        expectedRoot: sC.root,
        leafCount: 3,
      }),
    ).rejects.toThrow(SnapshotProofBusyError);

    // Proof HTTP route returns 503 + Retry-After: 5
    mockPrisma.reputationSnapshotEntry.findFirst.mockResolvedValueOnce({
      snapshotId: "snap_conc_4",
      leafIndex: 0,
      leafHash: sC.leaves[0].leafHash,
      leafHex: sC.leaves[0].leafHex,
      merkleProof: [],
      walletAddress: sC.leaves[0].wallet,
      ethWalletAddress: null,
      username: null,
      karma: BigInt(1),
      protocolReputationScore: 0,
      reputationMicroUsdc: BigInt(0),
      commentCount: 1,
      upvotesReceived: 1,
      downvotesReceived: 0,
      streakDays: 1,
      flags: 8,
      humanityVerified: false,
      gitcoinVerified: false,
      og69Verified: false,
      pohEligible: true,
      syncedToPdaTxSig: null,
      syncedAt: null,
      snapshot: {
        id: "snap_conc_4",
        epochDate: "2026-12-20",
        epochYyyymmdd: 20261220,
        reputationRoot: sC.root,
        leafCount: 3,
        totalKarma: BigInt(3),
        totalReputationMicroUsdc: BigInt(0),
        manifestCid: null,
        manifestCidHash: null,
        arweaveTxId: null,
        solanaTxSig: null,
        solanaSlot: null,
        onChainSnapshotPda: null,
        status: "anchored",
        createdAt: new Date(),
      },
    });

    const proofRes = await getReputationProofRoute(
      new NextRequest(`https://www.commentprotocol.com/api/v1/reputation/${sC.leaves[0].wallet}/proof`),
      { params: Promise.resolve({ wallet: sC.leaves[0].wallet }) },
    );
    expect(proofRes.status).toBe(503);
    expect(proofRes.headers.get("Retry-After")).toBe("5");

    release1();
    release2();
    await Promise.all([build1, build2]);
    expect(getSnapshotProofCacheStats().activeBuilds).toBe(0);
  });

  it("M-7 & M-8 (worker): workers validate Gregorian dates, reject non-localhost http://, align COMMITTER_CRON_SECRET, and detect null/regressing cursors as stalls", () => {
    for (const worker of [repWorker, poolWorker]) {
      expect(worker.isValidGregorianDate("2026-02-31")).toBe(false);
      expect(worker.isValidGregorianDate("2026-02-29")).toBe(false);
      expect(worker.isValidGregorianDate("2028-02-29")).toBe(true);
      expect(() => worker.parseArgs(["--epoch-date=2026-02-31"])).toThrow(/Gregorian/);

      expect(() => worker.resolveHttpBaseUrl("http://evil.example.com")).toThrow(
        /cleartext http/i,
      );
      expect(worker.resolveHttpBaseUrl("http://localhost:3000")).toBe(
        "http://localhost:3000",
      );
      expect(worker.resolveHttpBaseUrl("https://www.commentprotocol.com/")).toBe(
        "https://www.commentprotocol.com",
      );

      delete process.env.CRON_SECRET;
      delete process.env.VERCEL_CRON_SECRET;
      process.env.COMMITTER_CRON_SECRET = "committer-secret-aligned-123456";
      expect(worker.resolveCronSecret()).toBe("committer-secret-aligned-123456");
    }

    // M-8 worker stall detection
    expect(poolWorker.isCursorStalled("pool_05", null, 0)).toBe(true);
    expect(poolWorker.isCursorStalled("pool_05", "pool_05", 1)).toBe(true);
    expect(poolWorker.isCursorStalled("pool_05", "pool_04", 1)).toBe(true);
    expect(poolWorker.isCursorStalled("pool_05", "pool_06", 1)).toBe(false);
  });

  it("H-10 & H-11: distribute-pools rejects untrusted req.url origin (no SSRF), alerts on hop-25 / timeout, and chains with skipPreSync=1", async () => {
    process.env.CRON_SECRET = "cron-secret-long-enough-for-prod-1234";
    delete process.env.CRON_BASE_URL;
    delete process.env.NEXT_PUBLIC_SITE_URL;
    delete process.env.VERCEL_PROJECT_PRODUCTION_URL;
    delete process.env.CRON_ALLOWED_HOSTS;

    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    mockPrisma.prizePool.findMany.mockResolvedValue([
      { id: "pool_1", topicType: "domain", topicKey: "a.com" },
      { id: "pool_2", topicType: "domain", topicKey: "b.com" },
    ]);
    mockPrisma.prizePool.count.mockResolvedValue(2);
    mockPrisma.reputationSnapshot.findUnique.mockResolvedValue(null);
    mockPrisma.prizePool.findUnique.mockResolvedValue({
      id: "pool_1",
      topicType: "domain",
      topicKey: "a.com",
      solanaBalanceMicroUsdc: BigInt(0),
      ethBalanceMicroUsdc: BigInt(0),
      dailyDistributionBps: 100,
      topN: 30,
    });
    mockPrisma.prizePoolDistribution.findUnique.mockResolvedValue(null);

    // 1. Untrusted request Host with NO trusted env vars MUST fail closed (never self-chain to attacker host!)
    const evilReq = new Request(
      "https://attacker.example/api/cron/distribute-pools?epochDate=2026-12-29&batchSize=1&chain=1&skipPreSync=1",
      {
        method: "POST",
        headers: { Authorization: "Bearer cron-secret-long-enough-for-prod-1234" },
      },
    );
    const evilRes = await cronDistributePools(evilReq);
    const evilJson = await evilRes.json();
    expect(evilJson.selfChained).toBe(false);
    expect(afterCallbacks).toHaveLength(0);
    expect(errSpy).toHaveBeenCalledWith(
      expect.stringContaining("cannot self-chain"),
      expect.stringContaining("distribute_pools_untrusted_chain_origin"),
    );

    // 2. Trusted NEXT_PUBLIC_SITE_URL chains with skipPreSync=1, and timeout inside after() logs console.error (never swallowed!)
    errSpy.mockClear();
    process.env.NEXT_PUBLIC_SITE_URL = "https://www.commentprotocol.com";
    const okReq = new Request(
      "https://attacker.example/api/cron/distribute-pools?epochDate=2026-12-29&batchSize=1&chain=1&skipPreSync=1",
      {
        method: "POST",
        headers: { Authorization: "Bearer cron-secret-long-enough-for-prod-1234" },
      },
    );
    const okRes = await cronDistributePools(okReq);
    const okJson = await okRes.json();
    expect(okJson.selfChained).toBe(true);
    expect(afterCallbacks).toHaveLength(1);

    const timeoutErr = new Error("The operation timed out");
    timeoutErr.name = "TimeoutError";
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(timeoutErr);
    await afterCallbacks[0]();
    expect(fetchSpy).toHaveBeenCalledWith(
      expect.stringMatching(/^https:\/\/www\.commentprotocol\.com\/api\/cron\/distribute-pools\?.*skipPreSync=1/),
      expect.objectContaining({ method: "POST" }),
    );
    expect(errSpy).toHaveBeenCalledWith(
      expect.stringContaining("self-chain hop dispatch failed"),
      expect.stringContaining('"isTimeout":true'),
    );

    // 3. Hop-25 cap exhaustion logs explicit console.error alert
    errSpy.mockClear();
    afterCallbacks.length = 0;
    const hop25Req = new Request(
      "https://www.commentprotocol.com/api/cron/distribute-pools?epochDate=2026-12-29&batchSize=1&chain=1&skipPreSync=1&hop=25",
      {
        method: "POST",
        headers: { Authorization: "Bearer cron-secret-long-enough-for-prod-1234" },
      },
    );
    const hop25Res = await cronDistributePools(hop25Req);
    const hop25Json = await hop25Res.json();
    expect(hop25Json.selfChained).toBe(false);
    expect(errSpy).toHaveBeenCalledWith(
      expect.stringContaining("hop cap exhausted"),
      expect.stringContaining("distribute_pools_hop_cap_exhausted"),
    );
  });

  it("H-12, M-8 & M-9: distributeAllEligiblePools enforces 25s deadline break, retries transient errored pools once, and defers batch while snapshot is persisting in SPLITTER_SNAPSHOT_MODE", async () => {
    // M-9: SPLITTER_SNAPSHOT_MODE=true + snapshot.status === "persisting" defers instead of falling back
    process.env.SPLITTER_SNAPSHOT_MODE = "true";
    mockPrisma.prizePool.findMany.mockResolvedValueOnce([
      { id: "pool_1", topicType: "domain", topicKey: "a.com" },
    ]);
    mockPrisma.prizePool.count.mockResolvedValueOnce(1);
    mockPrisma.reputationSnapshot.findUnique.mockResolvedValue({
      id: "snap_p",
      epochYyyymmdd: 20261229,
      reputationRoot: "a".repeat(64),
      manifestCidHash: "b".repeat(64),
      leafCount: 10,
      status: "persisting",
    });

    const deferred = await distributeAllEligiblePools({
      epochDate: "2026-12-29",
      batchSize: 5,
      snapshotWaitTimeoutMs: 25,
      snapshotPollIntervalMs: 10,
    });
    expect(deferred.snapshotPersistingDeferred).toBe(true);
    expect(deferred.processedCount).toBe(0);
    expect(deferred.hasMore).toBe(true);

    // H-12: timeBudgetMs < 25s breaks loop immediately before starting any pool
    delete process.env.SPLITTER_SNAPSHOT_MODE;
    mockPrisma.prizePool.findMany.mockResolvedValueOnce([
      { id: "pool_1", topicType: "domain", topicKey: "a.com" },
    ]);
    mockPrisma.prizePool.count.mockResolvedValueOnce(1);
    mockPrisma.reputationSnapshot.findUnique.mockResolvedValueOnce(null);
    const tight = await distributeAllEligiblePools({
      epochDate: "2026-12-29",
      timeBudgetMs: MIN_POOL_LOOP_REMAINING_MS - 5_000,
    });
    expect(tight.timedOutBudget).toBe(true);
    expect(tight.processedCount).toBe(0);
    expect(tight.hasMore).toBe(true);

    // M-8: transient pre-commit pool error gets a bounded single retry and succeeds
    mockPrisma.prizePool.findMany.mockResolvedValueOnce([
      { id: "pool_retry", topicType: "domain", topicKey: "retry.com" },
    ]);
    mockPrisma.prizePool.count.mockResolvedValueOnce(1);
    mockPrisma.reputationSnapshot.findUnique.mockResolvedValueOnce(null);
    mockPrisma.prizePool.findUnique
      .mockRejectedValueOnce(new Error("transient db blip"))
      .mockResolvedValueOnce({
        id: "pool_retry",
        topicType: "domain",
        topicKey: "retry.com",
        solanaBalanceMicroUsdc: BigInt(0),
        ethBalanceMicroUsdc: BigInt(0),
        dailyDistributionBps: 100,
        topN: 30,
      });
    mockPrisma.prizePoolDistribution.findUnique.mockResolvedValueOnce(null);

    const recovered = await distributeAllEligiblePools({
      epochDate: "2026-12-29",
      batchSize: 5,
    });
    expect(recovered.errorCount).toBe(0);
    expect(recovered.skippedCount).toBe(1);
    expect(recovered.results[0].status).toBe("skipped_empty");
  });

  it("H-13: public cached routes emit ACAO: * and omit Origin from Vary (keeping Vary: Authorization only on auth-branching routes), and /api/domains?check= is private, no-store", async () => {
    const firefoxOrigin = "moz-extension://12345678-1234-1234-1234-123456789abc";
    const validWallet = Keypair.generate().publicKey.toBase58();
    const validHash = "a".repeat(64);

    // 1. GET /api/domains?check= -> private, no-store
    mockPrisma.domain.findUnique.mockResolvedValueOnce(null);
    const domainCheckRes = await getDomainsRoute(
      new NextRequest("https://www.commentprotocol.com/api/domains?check=example.com"),
    );
    expect(domainCheckRes.headers.get("Cache-Control")).toBe("private, no-store");

    // 2. Auth-branching routes: ACAO: *, Vary: Authorization (NO Origin!) when unauthed;
    //    reflected Origin + Vary: Origin, Authorization + private, no-store when authed.
    mockPrisma.prizePool.findMany.mockResolvedValue([]);
    const poolsPub = await getPoolsRoute(
      new NextRequest("https://www.commentprotocol.com/api/pools", {
        headers: { Origin: firefoxOrigin },
      }),
    );
    expect(poolsPub.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(poolsPub.headers.get("Vary")).toBe("Authorization");
    expect(poolsPub.headers.get("Cache-Control")).toContain("public,");

    mockAuth.getAuthedDbUser.mockResolvedValueOnce(null);
    const poolsAuth = await getPoolsRoute(
      new NextRequest("https://www.commentprotocol.com/api/pools", {
        headers: { Origin: firefoxOrigin, Authorization: "Bearer tok" },
      }),
    );
    expect(poolsAuth.headers.get("Access-Control-Allow-Origin")).toBe(firefoxOrigin);
    expect(poolsAuth.headers.get("Vary")).toContain("Origin");
    expect(poolsAuth.headers.get("Vary")).toContain("Authorization");
    expect(poolsAuth.headers.get("Cache-Control")).toBe("private, no-store");

    // /api/v1/reputation/[wallet] (auth-branching)
    mockReputation.getReputationPassport.mockResolvedValueOnce({
      wallet: validWallet,
      username: "alice",
    });
    const repPub = await getReputationRoute(
      new NextRequest(`https://www.commentprotocol.com/api/v1/reputation/${validWallet}`, {
        headers: { Origin: firefoxOrigin },
      }),
      { params: Promise.resolve({ wallet: validWallet }) },
    );
    expect(repPub.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(repPub.headers.get("Vary")).toBe("Authorization");

    // /api/v1/thread/[targetHash] (auth-branching)
    const threadPub = await getThreadRoute(
      new NextRequest(`https://www.commentprotocol.com/api/v1/thread/${validHash}`, {
        headers: { Origin: firefoxOrigin },
      }),
      { params: Promise.resolve({ targetHash: validHash }) },
    );
    expect(threadPub.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(threadPub.headers.get("Vary")).toBe("Authorization");

    // 3. Pure public routes (non-auth-branching): ACAO: * and NO Origin AND NO Authorization in Vary!
    const intelPub = await getIntelligenceRoute(
      new NextRequest(
        `https://www.commentprotocol.com/api/v1/target/${validHash}/intelligence?appId=topnews`,
        { headers: { Origin: firefoxOrigin } },
      ),
      { params: Promise.resolve({ targetHash: validHash }) },
    );
    expect(intelPub.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(intelPub.headers.get("Vary")).toBeNull();

    const trustPub = await getTrustUrlRoute(
      new NextRequest(
        "https://www.commentprotocol.com/api/v1/trust/url?url=https://example.com&appId=topnews",
        { headers: { Origin: firefoxOrigin } },
      ),
    );
    expect(trustPub.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(trustPub.headers.get("Vary")).toBeNull();

    mockPrisma.domain.findFirst.mockResolvedValueOnce(null);
    mockPrisma.prizePool.findFirst.mockResolvedValueOnce(null);
    const domainSumPub = await getDomainSummaryRoute(
      new NextRequest("https://www.commentprotocol.com/api/v1/domain/example.com/summary", {
        headers: { Origin: firefoxOrigin },
      }),
      { params: Promise.resolve({ hostname: "example.com" }) },
    );
    expect(domainSumPub.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(domainSumPub.headers.get("Vary")).toBeNull();

    mockPrisma.reputationSnapshot.findFirst.mockResolvedValueOnce({
      id: "snap_latest",
      epochDate: "2026-12-29",
      epochYyyymmdd: 20261229,
      reputationRoot: "d".repeat(64),
      leafCount: 1,
      totalKarma: BigInt(10),
      totalReputationMicroUsdc: BigInt(0),
      manifestCid: null,
      manifestCidHash: null,
      arweaveTxId: null,
      solanaTxSig: null,
      solanaSlot: null,
      onChainSnapshotPda: null,
      status: "anchored",
      createdAt: new Date(),
    });
    const latestSnapPub = await getLatestSnapshotRoute(
      new NextRequest("https://www.commentprotocol.com/api/v1/reputation/snapshots/latest", {
        headers: { Origin: firefoxOrigin },
      }),
    );
    expect(latestSnapPub.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(latestSnapPub.headers.get("Vary")).toBeNull();
  });

  it("H-15 & H-4: /api/me restricts PATCH to first-party CORS, restricts non-first-party OPTIONS to GET/OPTIONS, sets Vary: Origin, Authorization, and invalidates resolve-handles Redis keys on username change", async () => {
    const extOrigin = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";
    const fpOrigin = "https://www.commentprotocol.com";

    // OPTIONS from extension -> restricted to GET, OPTIONS
    const optExt = await optionsMeRoute(
      new NextRequest("https://www.commentprotocol.com/api/me", {
        method: "OPTIONS",
        headers: { Origin: extOrigin },
      }),
    );
    expect(optExt.headers.get("Access-Control-Allow-Methods")).toBe("GET, OPTIONS");
    expect(optExt.headers.get("Access-Control-Allow-Origin")).toBe(extOrigin);

    // OPTIONS from first-party -> allows GET, PATCH, OPTIONS
    const optFp = await optionsMeRoute(
      new NextRequest("https://www.commentprotocol.com/api/me", {
        method: "OPTIONS",
        headers: { Origin: fpOrigin },
      }),
    );
    expect(optFp.headers.get("Access-Control-Allow-Methods")).toContain("PATCH");
    expect(optFp.headers.get("Access-Control-Allow-Origin")).toBe(fpOrigin);

    // GET /api/me includes Vary: Origin, Authorization
    mockAuth.getAuthedDbUser.mockResolvedValueOnce(null);
    const getUnauth = await getMeRoute(
      new NextRequest("https://www.commentprotocol.com/api/me", {
        headers: { Origin: extOrigin },
      }),
    );
    expect(getUnauth.headers.get("Vary")).toContain("Origin");
    expect(getUnauth.headers.get("Vary")).toContain("Authorization");

    // PATCH /api/me from extension origin MUST NOT emit Access-Control-Allow-Origin
    mockAuth.getAuthedPrivyUser.mockResolvedValueOnce(null);
    const patchExt = await patchMeRoute(
      new NextRequest("https://www.commentprotocol.com/api/me", {
        method: "PATCH",
        headers: { Origin: extOrigin, "Content-Type": "application/json" },
        body: JSON.stringify({ username: "newname" }),
      }),
    );
    expect(patchExt.headers.get("Access-Control-Allow-Origin")).toBeNull();
    expect(patchExt.headers.get("Vary")).toContain("Authorization");

    // PATCH /api/me username change invalidates resolve-handles:v1:* keys in Redis (H-4)
    const solWallet = Keypair.generate().publicKey.toBase58();
    const ethWallet = "0xAbCdEf0123456789012345678901234567890123";
    mockRedisModule.getRedis.mockReturnValue(mockRedis);
    mockRedis.del.mockResolvedValueOnce(4);
    mockAuth.getAuthedPrivyUser.mockResolvedValueOnce({
      id: "u_me_1",
      privyDid: "did:privy:me1",
      username: "old_handle",
      about: null,
      email: "Alice@Example.com",
      emailVerifiedAt: new Date(),
      emailNotifications: true,
      ftdpConsentGranted: true,
      karma: 10,
      createdAt: new Date(),
      walletAddress: solWallet,
      ethWalletAddress: ethWallet,
      preferredPayoutChain: "solana",
      reputationMicroUsdc: BigInt(0),
      humanityExpiresAt: null,
      gitcoinExpiresAt: null,
    });
    mockPrisma.user.update.mockResolvedValueOnce({
      id: "u_me_1",
      privyDid: "did:privy:me1",
      username: "new_handle",
      about: null,
      email: "Alice@Example.com",
      emailVerifiedAt: new Date(),
      emailNotifications: true,
      ftdpConsentGranted: true,
      karma: 10,
      createdAt: new Date(),
      walletAddress: solWallet,
      ethWalletAddress: ethWallet,
      preferredPayoutChain: "solana",
      reputationMicroUsdc: BigInt(0),
      humanityExpiresAt: null,
      gitcoinExpiresAt: null,
    });

    const patchOk = await patchMeRoute(
      new NextRequest("https://www.commentprotocol.com/api/me", {
        method: "PATCH",
        headers: {
          Origin: fpOrigin,
          Authorization: "Bearer privy-tok",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ username: "new_handle" }),
      }),
    );
    expect(patchOk.status).toBe(200);
    expect(patchOk.headers.get("Access-Control-Allow-Origin")).toBe(fpOrigin);
    expect(patchOk.headers.get("Vary")).toContain("Origin");
    expect(patchOk.headers.get("Vary")).toContain("Authorization");

    const digest = (s: string) =>
      crypto.createHash("sha256").update(s, "utf8").digest("hex").slice(0, 32);
    expect(mockRedis.del).toHaveBeenCalledTimes(1);
    const deletedKeys = mockRedis.del.mock.calls[0] as string[];
    expect(deletedKeys).toEqual(
      expect.arrayContaining([
        `resolve-handles:v1:email:${digest("alice@example.com")}`,
        `resolve-handles:v1:wallet:${digest(solWallet)}`,
        `resolve-handles:v1:wallet:${digest(ethWallet.toLowerCase())}`,
        `resolve-handles:v1:privyDid:${digest("did:privy:me1")}`,
      ]),
    );
  });

  it("L-3: viewer-votes rejects appId > 64 chars with 400 and queries with orderBy: { createdAt: 'desc' }", async () => {
    const hash = "b".repeat(64);
    const badRes = await getViewerVotesRoute(
      new NextRequest(
        `https://www.commentprotocol.com/api/v1/thread/${hash}/viewer-votes?appId=${"x".repeat(65)}`,
      ),
      { params: Promise.resolve({ targetHash: hash }) },
    );
    expect(badRes.status).toBe(400);

    mockAuth.getAuthedDbUser.mockResolvedValueOnce({ id: "u_voter" });
    mockPrisma.protocolCommentVote.findMany.mockResolvedValueOnce([
      { commentId: "c1", value: 1 },
    ]);
    const okRes = await getViewerVotesRoute(
      new NextRequest(
        `https://www.commentprotocol.com/api/v1/thread/${hash}/viewer-votes?appId=topnews`,
        { headers: { Authorization: "Bearer tok" } },
      ),
      { params: Promise.resolve({ targetHash: hash }) },
    );
    expect(okRes.status).toBe(200);
    expect(mockPrisma.protocolCommentVote.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        orderBy: { createdAt: "desc" },
        take: 1000,
      }),
    );
  });

  it("H-14, M-10, M-11, C-4 (Option B) & L-2: FTDP script isolated to (shell) with forms:false/cookies:false, strict validation, CSP tightened, privacy policy discloses FTDP Data Unions, and profile toggle locked + null-checked", () => {
    // H-14 & M-10: root layout has ZERO FTDP script tags or inline scripts; (shell) mounts FtdpComplianceScript
    const rootLayout = fs.readFileSync(path.join(REPO_ROOT, "src/app/layout.tsx"), "utf8");
    expect(rootLayout).not.toContain("fairtradedata.org");
    expect(rootLayout).not.toContain("ftdp");
    expect(rootLayout).not.toContain("<Script");

    const shellLayout = fs.readFileSync(
      path.join(REPO_ROOT, "src/app/(shell)/layout.tsx"),
      "utf8",
    );
    expect(shellLayout).toContain("FtdpComplianceScript");

    // Validation rejects injection/malformed env vars and matches Comment Protocol's FTDP v1.7.0 compliance suite config
    const cfg = buildValidatedFtdpInitConfig({
      deploymentId: "</script><script>alert(1)</script>",
      contributorWallet: "not-a-wallet!!",
    });
    expect(cfg.deploymentId).toBe(
      "0x5c384abf198ff4c94867dfafe0c12ba37b37a5adf67490994eb50a725d58d1a5",
    );
    expect(cfg.contributorSolanaWallet).toBe(
      "dga7yi2pqYoMghGa21GrikdGiHNXZirx9gKSHfGRFmr",
    );
    expect(cfg.cookieBridge).toBe(false);
    expect(cfg.autoCapture).toEqual({
      pageViews: true,
      clicks: true,
      scrollDepth: true,
      forms: false,
      cookies: false,
      ecommerce: false,
    });
    expect(validateFtdpSnippetSri("sha384-abc123+/=")).toBe("sha384-abc123+/=");
    expect(validateFtdpSnippetSri("javascript:alert(1)")).toBeUndefined();

    // M-11, H-19 & H-20: CSP drops third-party fairtradedata.org script-src & 'unsafe-eval' in prod,
    // and drops bare https: / wss: wildcards from connect-src
    const csp = buildContentSecurityPolicy("/profile", true);
    expect(csp).not.toContain("https://fairtradedata.org/sdk/ftdp-snippet.js");
    expect(csp).not.toContain("'unsafe-eval'");
    const connectDirective = csp
      .split(";")
      .map((s) => s.trim())
      .find((s) => s.startsWith("connect-src "))!;
    const connectTokens = connectDirective.split(/\s+/);
    expect(connectTokens).toContain("https://ftdp-node-production.up.railway.app");
    expect(connectTokens).not.toContain("https:");
    expect(connectTokens).not.toContain("wss:");

    // C-4 Option B: privacy/page.tsx §3.3 transparently discloses FTDP Data Unions
    const privacySrc = fs.readFileSync(
      path.join(REPO_ROOT, "src/app/privacy/page.tsx"),
      "utf8",
    );
    expect(privacySrc).toContain("ftdp-node-production.up.railway.app");
    expect(privacySrc).toContain("ftdp-panorama-behavioral-ad-union");
    expect(privacySrc).toContain("du_ecommerce_shopping_intent");
    expect(privacySrc).toContain("du_ai_training_verified");
    expect(privacySrc).toContain("du_topnews_crypto_pulse");
    expect(privacySrc).toContain("du_ugc_creator_trends");
    expect(privacySrc).toContain("6-hour rotating");
    expect(privacySrc).toContain("/profile");

    // L-2: profile/page.tsx locks checkboxes while saving, checks `if (!updated)`, and syncs local consent
    const profileSrc = fs.readFileSync(
      path.join(REPO_ROOT, "src/app/(shell)/profile/page.tsx"),
      "utf8",
    );
    expect(profileSrc).toContain("disabled={ftdpSaving}");
    expect(profileSrc).toContain("disabled={notifSaving}");
    expect(profileSrc).toContain("if (!updated)");
    expect(profileSrc).toContain("FTDP_CONSENT_STORAGE_KEY");
    expect(profileSrc).toContain("FTDP_CONSENT_CHANGED_EVENT");
  });
});
