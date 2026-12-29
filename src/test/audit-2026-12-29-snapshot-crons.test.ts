import fs from "node:fs";
import path from "node:path";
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

const mockPrisma = vi.hoisted(() => ({
  user: {
    findMany: vi.fn(),
  },
  comment: {
    groupBy: vi.fn(async () => []),
  },
  meme: {
    groupBy: vi.fn(async () => []),
  },
  protocolComment: {
    groupBy: vi.fn(async () => []),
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
    updateMany: vi.fn(async () => ({ count: 1 })),
    deleteMany: vi.fn(),
  },
  reputationSnapshotEntry: {
    createMany: vi.fn(),
    findFirst: vi.fn(),
    findMany: vi.fn(),
    count: vi.fn(),
  },
  prizePool: {
    findMany: vi.fn(),
    findUnique: vi.fn(),
    count: vi.fn(),
  },
  prizePoolDistribution: {
    findUnique: vi.fn(),
    count: vi.fn(async () => 0),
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
  uploadJsonToArweave: vi.fn(async () => null),
  arweaveTxUrl: vi.fn((txId: string) => `https://arweave.net/${txId}`),
  fetchJsonFromArweaveDetailed: vi.fn(async () => ({ status: "not_found" })),
  fetchWithSafeGatewayRedirects: vi.fn(async () => null),
}));

const mockStreak = vi.hoisted(() => ({
  computeUserStreaksBatch: vi.fn(async () => new Map()),
}));

const mockPrivyWallets = vi.hoisted(() => ({
  getPrivySolanaServerWallet: vi.fn(),
  signAndSendSolanaTxViaPrivy: vi.fn(),
}));

const mockSolanaRpc = vi.hoisted(() => ({
  createSolanaConnection: vi.fn(() => ({
    rpcEndpoint: "https://mock-rpc.test",
    getAccountInfo: vi.fn(async () => null),
  })),
  redactRpcError: vi.fn((err: unknown) =>
    err instanceof Error ? err.message : String(err),
  ),
}));

const mockRedisModule = vi.hoisted(() => ({
  getRedis: vi.fn(() => null),
}));

vi.mock("@/lib/prisma", () => ({ prisma: mockPrisma }));
vi.mock("@/lib/redis", () => mockRedisModule);
vi.mock("@/lib/protocol/committer", () => mockCommitter);
vi.mock("@/lib/protocol/ipfs", () => mockIpfs);
vi.mock("@/lib/protocol/arweave", () => mockArweave);
vi.mock("@/lib/streak", () => mockStreak);
vi.mock("@/lib/privy-server-wallets", () => mockPrivyWallets);
vi.mock("@/lib/protocol/rpc", () => mockSolanaRpc);

import {
  bytesToHex,
  encodeReputationLeafV1,
} from "@/lib/protocol/reputation-leaf";
import {
  clearSnapshotProofCache,
  createAndAnchorReputationSnapshot,
  resolveTopNewsFeedConfig,
} from "@/lib/protocol/reputation-snapshot";
import { GET as cronReputationSnapshot } from "@/app/api/cron/reputation-snapshot/route";
import { POST as cronDistributePools } from "@/app/api/cron/distribute-pools/route";

const REPO_ROOT = process.cwd();

describe("2026-12-29 Audit L1 Remediation — Snapshots & Crons (M-12, M-13, M-14, L-11)", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.clearAllMocks();
    afterCallbacks.length = 0;
    process.env = { ...originalEnv };
    clearSnapshotProofCache();
    delete process.env.REPUTATION_PDA_SYNC_ENABLED;
    delete process.env.COMMENT_PROTOCOL_PROGRAM_ID;
    delete process.env.TOPNEWS_SNAPSHOT_FEED_SECRET;
    delete process.env.L2_RANKING_SYNC_SECRET;
    delete process.env.CRON_SECRET;
    mockPrivyWallets.getPrivySolanaServerWallet.mockReturnValue(null);
    mockPrisma.comment.groupBy.mockResolvedValue([]);
    mockPrisma.meme.groupBy.mockResolvedValue([]);
    mockPrisma.protocolComment.groupBy.mockResolvedValue([]);
    mockPrisma.reputationSnapshot.updateMany.mockResolvedValue({ count: 1 });
    mockStreak.computeUserStreaksBatch.mockResolvedValue(new Map());
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.env = { ...originalEnv };
    clearSnapshotProofCache();
  });

  it("M-12: schema & idempotent migration define ReputationSnapshot.updatedAt; manifest includes userId and resume/chunks touch updatedAt without dropping userId", async () => {
    const schemaSrc = fs.readFileSync(
      path.join(REPO_ROOT, "prisma/schema.prisma"),
      "utf8",
    );
    expect(schemaSrc).toMatch(
      /model ReputationSnapshot\s*\{[\s\S]*updatedAt\s+DateTime\s+@default\(now\(\)\)\s+@updatedAt/,
    );
    const migPath = path.join(
      REPO_ROOT,
      "prisma/migrations/20261229120000_reputation_snapshot_updated_at/migration.sql",
    );
    expect(fs.existsSync(migPath)).toBe(true);
    const migSql = fs.readFileSync(migPath, "utf8");
    expect(migSql).toContain('ALTER TABLE "ReputationSnapshot"');
    expect(migSql).toContain('ADD COLUMN IF NOT EXISTS "updatedAt"');

    // 1. Fresh snapshot embeds `userId` in `manifestObj.entries`, uses 64-bit hashtextextended lock, and touches updatedAt per chunk
    const w1 = Keypair.generate().publicKey.toBase58();
    mockPrisma.reputationSnapshot.findUnique.mockResolvedValue(null);
    mockPrisma.user.findMany.mockResolvedValueOnce([
      {
        id: "user_cuid_m12",
        username: "alice_m12",
        walletAddress: w1,
        ethWalletAddress: null,
        karma: 25,
        protocolReputationScore: 5,
        reputationMicroUsdc: BigInt(1_000_000),
        humanityVerified: true,
        humanityExpiresAt: null,
        gitcoinVerified: false,
        gitcoinExpiresAt: null,
        og69Verified: false,
      },
    ]);

    let pinnedManifest: Record<string, unknown> | null = null;
    mockIpfs.pinJsonObject.mockImplementationOnce(async (_name, obj) => {
      pinnedManifest = obj as Record<string, unknown>;
      return {
        cid: "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
        cidHash: "a".repeat(64),
        uri: "ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
      };
    });
    mockCommitter.anchorSolanaMemo.mockResolvedValueOnce({
      sig: "5MemoSigM12_111111111111111111111111111111111",
      slot: 330_000_001,
    });

    const lockSqlCalls: string[] = [];
    mockPrisma.$transaction.mockImplementation(
      async (fn: (tx: typeof mockPrisma) => Promise<unknown>) =>
        fn({
          ...mockPrisma,
          $executeRaw: vi.fn(async (strings: TemplateStringsArray) => {
            lockSqlCalls.push(strings.join("?"));
            return 0;
          }),
          reputationSnapshot: {
            ...mockPrisma.reputationSnapshot,
            create: vi.fn(async ({ data }) => ({
              id: "snap_m12_fresh",
              ...data,
              createdAt: new Date(),
              updatedAt: new Date(),
            })),
          },
          reputationSnapshotEntry: {
            ...mockPrisma.reputationSnapshotEntry,
            createMany: vi.fn(async ({ data }) => ({ count: data.length })),
          },
        } as unknown as typeof mockPrisma),
    );
    mockPrisma.reputationSnapshotEntry.count.mockResolvedValueOnce(1);
    mockPrisma.reputationSnapshot.update.mockImplementationOnce(async ({ data }) => ({
      id: "snap_m12_fresh",
      epochDate: "2026-12-29",
      epochYyyymmdd: 20261229,
      reputationRoot: String((pinnedManifest as { reputationRoot?: string })?.reputationRoot ?? "a".repeat(64)),
      leafCount: 1,
      totalKarma: BigInt(30),
      totalReputationMicroUsdc: BigInt(1_000_000),
      manifestCid: "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
      manifestCidHash: "a".repeat(64),
      arweaveTxId: null,
      solanaTxSig: data.solanaTxSig,
      solanaSlot: data.solanaSlot,
      onChainSnapshotPda: data.onChainSnapshotPda,
      status: data.status,
      createdAt: new Date(),
      updatedAt: new Date(),
    }));

    await createAndAnchorReputationSnapshot("2026-12-29");

    // Verify manifestObj.entries contains userId
    expect(pinnedManifest).not.toBeNull();
    const manifestEntries = (pinnedManifest as unknown as { entries: Array<{ userId?: string }> }).entries;
    expect(manifestEntries).toHaveLength(1);
    expect(manifestEntries[0].userId).toBe("user_cuid_m12");

    // Verify updatedAt heartbeat was touched after chunk persistence
    expect(mockPrisma.reputationSnapshot.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "snap_m12_fresh", status: "persisting" },
        data: { updatedAt: expect.any(Date) },
      }),
    );

    // L-11.3: Verify 64-bit hashtextextended advisory lock was used
    expect(
      lockSqlCalls.some((s) => s.includes("pg_advisory_xact_lock(hashtextextended(")),
    ).toBe(true);
    expect(lockSqlCalls.some((s) => s.includes("hashtext("))).toBe(false);

    // 2. Resume path touches updatedAt AND preserves userId from pinned manifest
    vi.clearAllMocks();
    mockPrisma.reputationSnapshot.updateMany.mockResolvedValue({ count: 1 });
    const leafBytes = encodeReputationLeafV1({
      epochYyyymmdd: 20261229,
      wallet: w1,
      karma: BigInt(30),
      reputationMicroUsdc: BigInt(1_000_000),
      commentCount: 5,
      upvotesReceived: 10,
      downvotesReceived: 0,
      streakDays: 2,
      humanityVerified: true,
    });
    const leafHashBuf = rfc6962LeafHash(leafBytes);
    const tree = buildRfc6962MerkleTree([leafHashBuf]);

    mockPrisma.reputationSnapshot.findUnique.mockResolvedValueOnce({
      id: "snap_m12_resume",
      epochDate: "2026-12-29",
      epochYyyymmdd: 20261229,
      reputationRoot: tree.rootHex,
      leafCount: 1,
      totalKarma: BigInt(30),
      totalReputationMicroUsdc: BigInt(1_000_000),
      manifestCid: "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
      manifestCidHash: "a".repeat(64),
      arweaveTxId: null,
      solanaTxSig: "5AnchoredResumeSig11111111111111111111111111",
      solanaSlot: BigInt(330_000_002),
      onChainSnapshotPda: null,
      status: "persisting",
      createdAt: new Date(Date.now() - 25 * 60_000),
      updatedAt: new Date(Date.now() - 20 * 60_000),
    });
    mockPrisma.protocolIpfsBlob.findUnique.mockResolvedValueOnce({
      cid: "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
      json: JSON.stringify({
        version: 1,
        schema: "reputation_snapshot.v1",
        epochDate: "2026-12-29",
        epochYyyymmdd: 20261229,
        reputationRoot: tree.rootHex,
        leafCount: 1,
        entries: [
          {
            leafIndex: 0,
            walletAddress: w1,
            ethWalletAddress: null,
            userId: "user_cuid_m12",
            username: "alice_m12",
            karma: "30",
            protocolReputationScore: 5,
            reputationMicroUsdc: "1000000",
            commentCount: 5,
            upvotesReceived: 10,
            downvotesReceived: 0,
            streakDays: 2,
            humanityVerified: true,
            gitcoinVerified: false,
            og69Verified: false,
            pohEligible: true,
            leafHex: bytesToHex(leafBytes),
            leafHash: leafHashBuf.toString("hex"),
          },
        ],
      }),
    });

    let resumedRows: Array<Record<string, unknown>> = [];
    mockPrisma.$transaction.mockImplementation(
      async (fn: (tx: typeof mockPrisma) => Promise<unknown>) =>
        fn({
          ...mockPrisma,
          reputationSnapshotEntry: {
            ...mockPrisma.reputationSnapshotEntry,
            createMany: vi.fn(async ({ data }) => {
              resumedRows = data;
              return { count: data.length };
            }),
          },
        } as unknown as typeof mockPrisma),
    );
    mockPrisma.reputationSnapshotEntry.count.mockResolvedValueOnce(1);
    mockPrisma.reputationSnapshot.update.mockImplementationOnce(async ({ data }) => ({
      id: "snap_m12_resume",
      epochDate: "2026-12-29",
      epochYyyymmdd: 20261229,
      reputationRoot: tree.rootHex,
      leafCount: 1,
      totalKarma: BigInt(30),
      totalReputationMicroUsdc: BigInt(1_000_000),
      manifestCid: "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
      manifestCidHash: "a".repeat(64),
      arweaveTxId: null,
      solanaTxSig: data.solanaTxSig,
      solanaSlot: data.solanaSlot,
      onChainSnapshotPda: data.onChainSnapshotPda,
      status: data.status,
      createdAt: new Date(Date.now() - 25 * 60_000),
      updatedAt: new Date(),
    }));

    const resumedSummary = await createAndAnchorReputationSnapshot("2026-12-29");
    expect(resumedSummary.status).toBe("anchored");
    expect(resumedRows).toHaveLength(1);
    expect(resumedRows[0].userId).toBe("user_cuid_m12");
    // Touched on resume start AND after chunk persist (>= 2 times)
    expect(mockPrisma.reputationSnapshot.updateMany.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it("M-13 + whitespace REPUTATION_PDA_SYNC_ENABLED: populates solanaTxSig from PDA txSig when Memo solanaTxSig is null (both fresh build and anchor-only retry)", async () => {
    process.env.REPUTATION_PDA_SYNC_ENABLED = "  TRUE \n";
    process.env.COMMENT_PROTOCOL_PROGRAM_ID = "3ft8KQ6hA98SdfH3j8RDVpfpFCHpzoZn4zsVRUzVaPdY";
    mockPrivyWallets.getPrivySolanaServerWallet.mockReturnValue({
      id: "privy_admin_1",
      address: Keypair.generate().publicKey.toBase58(),
    });

    // 1. Anchor-only retry path on existing "indexed" snapshot
    mockPrisma.reputationSnapshot.findUnique.mockResolvedValueOnce({
      id: "snap_indexed_retry",
      epochDate: "2026-12-29",
      epochYyyymmdd: 20261229,
      reputationRoot: "a".repeat(64),
      leafCount: 5,
      totalKarma: BigInt(100),
      totalReputationMicroUsdc: BigInt(0),
      manifestCid: "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
      manifestCidHash: "b".repeat(64),
      arweaveTxId: null,
      solanaTxSig: null,
      solanaSlot: null,
      onChainSnapshotPda: null,
      status: "indexed",
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    // Memo returns null, PDA write succeeds with a txSig
    mockCommitter.anchorSolanaMemo.mockResolvedValueOnce(null);
    mockPrivyWallets.signAndSendSolanaTxViaPrivy.mockResolvedValueOnce(
      "5PdaTxSigAnchorRetry1111111111111111111111111",
    );
    mockPrisma.reputationSnapshot.update.mockImplementationOnce(async ({ data }) => ({
      id: "snap_indexed_retry",
      epochDate: "2026-12-29",
      epochYyyymmdd: 20261229,
      reputationRoot: "a".repeat(64),
      leafCount: 5,
      totalKarma: BigInt(100),
      totalReputationMicroUsdc: BigInt(0),
      manifestCid: "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
      manifestCidHash: "b".repeat(64),
      arweaveTxId: null,
      solanaTxSig: data.solanaTxSig,
      solanaSlot: data.solanaSlot,
      onChainSnapshotPda: data.onChainSnapshotPda,
      status: data.status,
      createdAt: new Date(),
      updatedAt: new Date(),
    }));

    const retrySummary = await createAndAnchorReputationSnapshot("2026-12-29");
    expect(retrySummary.status).toBe("anchored");
    expect(retrySummary.onChainSnapshotPda).toBeTruthy();
    expect(retrySummary.solanaTxSig).toBe(
      "5PdaTxSigAnchorRetry1111111111111111111111111",
    );

    // 2. Fresh snapshot build where Memo fails (returns null) and PDA write succeeds
    vi.clearAllMocks();
    mockPrivyWallets.getPrivySolanaServerWallet.mockReturnValue({
      id: "privy_admin_1",
      address: Keypair.generate().publicKey.toBase58(),
    });
    mockPrisma.comment.groupBy.mockResolvedValue([]);
    mockPrisma.meme.groupBy.mockResolvedValue([]);
    mockPrisma.protocolComment.groupBy.mockResolvedValue([]);
    mockPrisma.reputationSnapshot.updateMany.mockResolvedValue({ count: 1 });
    mockStreak.computeUserStreaksBatch.mockResolvedValue(new Map());

    const w1 = Keypair.generate().publicKey.toBase58();
    mockPrisma.reputationSnapshot.findUnique.mockResolvedValue(null);
    mockPrisma.user.findMany.mockResolvedValueOnce([
      {
        id: "u_pda_1",
        username: "pda_user",
        walletAddress: w1,
        ethWalletAddress: null,
        karma: 10,
        protocolReputationScore: 0,
        reputationMicroUsdc: BigInt(0),
        humanityVerified: false,
        humanityExpiresAt: null,
        gitcoinVerified: false,
        gitcoinExpiresAt: null,
        og69Verified: false,
      },
    ]);
    mockIpfs.pinJsonObject.mockResolvedValueOnce({
      cid: "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
      cidHash: "c".repeat(64),
      uri: "ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
    });
    mockCommitter.anchorSolanaMemo.mockResolvedValueOnce(null);
    mockPrivyWallets.signAndSendSolanaTxViaPrivy.mockResolvedValueOnce(
      "5PdaTxSigFreshBuild22222222222222222222222222",
    );
    mockPrisma.$transaction.mockImplementation(
      async (fn: (tx: typeof mockPrisma) => Promise<unknown>) =>
        fn({
          ...mockPrisma,
          reputationSnapshot: {
            ...mockPrisma.reputationSnapshot,
            create: vi.fn(async ({ data }) => ({
              id: "snap_fresh_pda",
              ...data,
              createdAt: new Date(),
              updatedAt: new Date(),
            })),
          },
          reputationSnapshotEntry: {
            ...mockPrisma.reputationSnapshotEntry,
            createMany: vi.fn(async ({ data }) => ({ count: data.length })),
          },
        } as unknown as typeof mockPrisma),
    );
    mockPrisma.reputationSnapshotEntry.count.mockResolvedValueOnce(1);
    mockPrisma.reputationSnapshot.update.mockImplementationOnce(async ({ data }) => ({
      id: "snap_fresh_pda",
      epochDate: "2026-12-28",
      epochYyyymmdd: 20261228,
      reputationRoot: "d".repeat(64),
      leafCount: 1,
      totalKarma: BigInt(10),
      totalReputationMicroUsdc: BigInt(0),
      manifestCid: "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
      manifestCidHash: "c".repeat(64),
      arweaveTxId: null,
      solanaTxSig: data.solanaTxSig,
      solanaSlot: data.solanaSlot,
      onChainSnapshotPda: data.onChainSnapshotPda,
      status: data.status,
      createdAt: new Date(),
      updatedAt: new Date(),
    }));

    const freshSummary = await createAndAnchorReputationSnapshot("2026-12-28");
    expect(freshSummary.status).toBe("anchored");
    expect(freshSummary.onChainSnapshotPda).toBeTruthy();
    expect(freshSummary.solanaTxSig).toBe(
      "5PdaTxSigFreshBuild22222222222222222222222222",
    );
  });

  it("M-14: distribute-pools self-chain uses 285s timeout matching hop budget and cancels response body cleanly", async () => {
    process.env.CRON_SECRET = "cron-secret-long-enough-for-prod-1234";
    process.env.NEXT_PUBLIC_SITE_URL = "https://www.commentprotocol.com";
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

    const req = new Request(
      "https://www.commentprotocol.com/api/cron/distribute-pools?epochDate=2026-12-29&batchSize=1&chain=1&skipPreSync=1",
      {
        method: "POST",
        headers: { Authorization: "Bearer cron-secret-long-enough-for-prod-1234" },
      },
    );
    const res = await cronDistributePools(req);
    const json = (await res.json()) as { selfChained: boolean };
    expect(json.selfChained).toBe(true);
    expect(afterCallbacks).toHaveLength(1);

    // 1. Successful downstream hop cancels body and emits zero errors
    const cancelSpy = vi.fn(async () => {});
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce({
      ok: true,
      status: 200,
      body: { cancel: cancelSpy },
    } as unknown as Response);
    await afterCallbacks[0]();
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(errSpy).not.toHaveBeenCalled();

    // 2. Genuine timeout past 285s logs timeoutMs: 285000 (NOT 25000!)
    const timeoutErr = new Error("The operation timed out");
    timeoutErr.name = "TimeoutError";
    vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(timeoutErr);
    await afterCallbacks[0]();
    expect(errSpy).toHaveBeenCalledWith(
      expect.stringContaining("self-chain hop dispatch failed"),
      expect.stringContaining('"timeoutMs":285000'),
    );
  });

  it("L-11.1 & L-11.4: cancels non-2xx feed body, logs production alert when TopNews feed config is null, and /api/cron/reputation-snapshot returns anchored flag + logs prod alert when unanchored", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    // L-11.1b: In production, unconfigured TopNews feed logs explicit console.error
    (process.env as Record<string, string | undefined>).NODE_ENV = "production";
    expect(resolveTopNewsFeedConfig()).toBeNull();
    expect(errSpy).toHaveBeenCalledWith(
      expect.stringContaining("TopNews snapshot feed is unconfigured in production"),
      expect.stringContaining('"alert":"topnews_snapshot_feed_unconfigured"'),
    );

    // L-11.1a: Non-2xx response cancels response body stream
    errSpy.mockClear();
    (process.env as Record<string, string | undefined>).NODE_ENV = "test";
    process.env.TOPNEWS_API_URL = "https://topnews.test";
    process.env.TOPNEWS_SNAPSHOT_FEED_SECRET = "dedicated-feed-secret-24-chars-ok";
    const cancelSpy = vi.fn(async () => {});
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce({
      ok: false,
      status: 503,
      body: { cancel: cancelSpy },
    } as unknown as Response);
    mockPrisma.reputationSnapshot.findUnique.mockResolvedValueOnce(null);
    mockPrisma.user.findMany.mockResolvedValueOnce([]);
    await createAndAnchorReputationSnapshot("2026-12-27");
    expect(cancelSpy).toHaveBeenCalledTimes(1);

    // L-11.4: /api/cron/reputation-snapshot returns anchored: false + warning + logs prod alert when status !== "anchored"
    errSpy.mockClear();
    (process.env as Record<string, string | undefined>).NODE_ENV = "production";
    process.env.CRON_SECRET = "cron-secret-reputation-snapshot-test-1234";
    mockPrisma.reputationSnapshot.findUnique.mockResolvedValueOnce({
      id: "snap_unanchored",
      epochDate: "2026-12-27",
      epochYyyymmdd: 20261227,
      reputationRoot: "a".repeat(64),
      leafCount: 3,
      totalKarma: BigInt(10),
      totalReputationMicroUsdc: BigInt(0),
      manifestCid: "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
      manifestCidHash: "b".repeat(64),
      arweaveTxId: null,
      solanaTxSig: null,
      solanaSlot: null,
      onChainSnapshotPda: null,
      status: "indexed",
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    mockCommitter.anchorSolanaMemo.mockResolvedValueOnce(null);

    const unanchoredRes = await cronReputationSnapshot(
      new Request(
        "https://www.commentprotocol.com/api/cron/reputation-snapshot?epochDate=2026-12-27",
        {
          headers: { Authorization: "Bearer cron-secret-reputation-snapshot-test-1234" },
        },
      ),
    );
    expect(unanchoredRes.status).toBe(200);
    const unanchoredJson = (await unanchoredRes.json()) as {
      ok: boolean;
      anchored: boolean;
      warning?: string;
    };
    expect(unanchoredJson.ok).toBe(true);
    expect(unanchoredJson.anchored).toBe(false);
    expect(unanchoredJson.warning).toContain('status "indexed"');
    expect(errSpy).toHaveBeenCalledWith(
      expect.stringContaining("completed without on-chain anchor"),
      expect.stringContaining('"alert":"reputation_snapshot_not_anchored"'),
    );

    // Anchored snapshot returns anchored: true with no warning and no prod error alert
    errSpy.mockClear();
    mockPrisma.reputationSnapshot.findUnique.mockResolvedValueOnce({
      id: "snap_anchored",
      epochDate: "2026-12-28",
      epochYyyymmdd: 20261228,
      reputationRoot: "e".repeat(64),
      leafCount: 3,
      totalKarma: BigInt(10),
      totalReputationMicroUsdc: BigInt(0),
      manifestCid: "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
      manifestCidHash: "b".repeat(64),
      arweaveTxId: null,
      solanaTxSig: "5AnchoredSigFinal1111111111111111111111111111",
      solanaSlot: BigInt(330_000_010),
      onChainSnapshotPda: null,
      status: "anchored",
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const anchoredRes = await cronReputationSnapshot(
      new Request(
        "https://www.commentprotocol.com/api/cron/reputation-snapshot?epochDate=2026-12-28",
        {
          headers: { Authorization: "Bearer cron-secret-reputation-snapshot-test-1234" },
        },
      ),
    );
    const anchoredJson = (await anchoredRes.json()) as {
      ok: boolean;
      anchored: boolean;
      warning?: string;
    };
    expect(anchoredJson.ok).toBe(true);
    expect(anchoredJson.anchored).toBe(true);
    expect(anchoredJson.warning).toBeUndefined();
    expect(errSpy).not.toHaveBeenCalled();
  });
});
