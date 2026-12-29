import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";
import { Keypair } from "@solana/web3.js";
import bs58 from "bs58";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockPrisma = vi.hoisted(() => ({
  user: {
    findUnique: vi.fn(),
    findMany: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
  },
  comment: {
    groupBy: vi.fn(),
  },
  meme: {
    groupBy: vi.fn(),
  },
  protocolApp: {
    findUnique: vi.fn(),
  },
  protocolComment: {
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    findMany: vi.fn(),
    create: vi.fn(),
    count: vi.fn(),
    groupBy: vi.fn(),
  },
  protocolCommentVote: {
    findMany: vi.fn(),
  },
  protocolIpfsBlob: {
    upsert: vi.fn(),
    findUnique: vi.fn(),
    findMany: vi.fn(),
  },
  protocolThreadGate: {
    findUnique: vi.fn(),
  },
  protocolDailyQuota: {
    upsert: vi.fn(),
    findUnique: vi.fn(),
  },
  reputationSnapshot: {
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    deleteMany: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
  },
  reputationSnapshotEntry: {
    createMany: vi.fn(),
    findFirst: vi.fn(),
    findMany: vi.fn(),
  },
  protocolBatch: {
    findMany: vi.fn(async () => []),
  },
  protocolActionBatch: {
    findMany: vi.fn(async () => []),
  },
  prizePool: {
    findUnique: vi.fn(),
    findMany: vi.fn(),
    count: vi.fn(),
  },
  prizePoolDistribution: {
    count: vi.fn(),
  },
  $transaction: vi.fn(),
}));

const mockCommitter = vi.hoisted(() => ({
  anchorSolanaMemo: vi.fn(),
}));

const mockArweave = vi.hoisted(() => ({
  uploadJsonToArweave: vi.fn(),
  arweaveTxUrl: vi.fn((txId: string) => `https://arweave.net/${txId}`),
  fetchWithSafeGatewayRedirects: vi.fn(),
}));

const mockStreak = vi.hoisted(() => ({
  computeUserStreaksBatch: vi.fn(),
}));

const mockFtdp = vi.hoisted(() => ({
  emitFtdpCommentEvent: vi.fn(),
  emitFtdpVoteEvent: vi.fn(),
}));

const mockRateLimit = vi.hoisted(() => ({
  checkRateLimit: vi.fn(async () => ({
    allowed: true,
    remaining: 100,
    resetAt: Date.now() + 60_000,
    limit: 120,
  })),
  getClientIp: vi.fn(() => "127.0.0.1"),
  rateLimitHeaders: vi.fn(() => ({})),
}));

const mockApiAuth = vi.hoisted(() => ({
  getAuthedDbUser: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({ prisma: mockPrisma }));
vi.mock("@/lib/protocol/committer", () => mockCommitter);
vi.mock("@/lib/protocol/arweave", () => mockArweave);
vi.mock("@/lib/streak", () => mockStreak);
vi.mock("@/lib/ftdp/client", () => mockFtdp);
vi.mock("@/lib/rate-limit", () => mockRateLimit);
vi.mock("@/lib/auth-user", () => mockApiAuth);

import {
  buildSignatureMessage,
  buildUnsignedComment,
} from "@/lib/protocol/canonical-comment";
import type { CanonicalCommentV1 } from "@/lib/protocol/constants";
import { isLocalCommentCid, verifyCidHash } from "@/lib/protocol/ipfs";
import { ingestSignedComment } from "@/lib/protocol/service";
import {
  SNAPSHOT_ENTRY_CHUNK_SIZE,
  SNAPSHOT_USER_PAGE_SIZE,
  createAndAnchorReputationSnapshot,
  resolveSnapshotEntryMerkleProof,
} from "@/lib/protocol/reputation-snapshot";
import {
  bytes32ToBase58,
  verifyReputationLeafProofAsync,
} from "@/lib/protocol/reputation-leaf";
import {
  bumpDomainCommentCount,
  getRedis,
  resetRedisClientForTests,
} from "@/lib/redis";
import { maybeBumpWalletAgedTier } from "@/lib/protocol/wallet-aged-tier";
import { GET as getThreadRoute } from "@/app/api/v1/thread/[targetHash]/route";
import { GET as getViewerVotesRoute } from "@/app/api/v1/thread/[targetHash]/viewer-votes/route";
import { distributeAllEligiblePools } from "@/lib/prize-pools/service";

const ED25519_PKCS8_PREFIX = Buffer.from(
  "302e020100300506032b657004220420",
  "hex",
);

function signCanonicalComment(
  unsigned: Omit<CanonicalCommentV1, "signature">,
  kp: Keypair,
): CanonicalCommentV1 {
  const payload = buildSignatureMessage(unsigned);
  const seed = Buffer.from(kp.secretKey.slice(0, 32));
  const privateKey = crypto.createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]),
    format: "der",
    type: "pkcs8",
  });
  const sig = crypto.sign(null, Buffer.from(payload, "utf8"), privateKey);
  return {
    ...unsigned,
    signature: bs58.encode(sig),
  };
}

function deterministicSolanaWallet(index: number): string {
  const buf = new Uint8Array(32);
  // Deterministic non-zero 32-byte value unique per index (fast base58 encode for 50k scale test)
  buf[0] = 0x11;
  buf[1] = (index >>> 24) & 0xff;
  buf[2] = (index >>> 16) & 0xff;
  buf[3] = (index >>> 8) & 0xff;
  buf[4] = index & 0xff;
  buf[31] = 0x7f;
  return bytes32ToBase58(buf);
}

describe("P0/P1 Scaling Remediation Verification Suite", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.clearAllMocks();
    process.env = { ...originalEnv };
    resetRedisClientForTests();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.env = { ...originalEnv };
    resetRedisClientForTests();
  });

  it("1. ingestSignedComment completes in <50ms with 0 Pinata HTTP calls and 0 ProtocolIpfsBlob dual-writes", async () => {
    process.env.PINATA_JWT = "fake-pinata-jwt-must-not-be-called";
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      throw new Error(`Unexpected outbound fetch during sync comment write: ${String(input)}`);
    });

    const kp = Keypair.generate();
    const targetUrl = "https://example.com/scaling-test";
    const createdAtIso = new Date().toISOString();
    const unsigned = buildUnsignedComment({
      author: kp.publicKey.toBase58(),
      target: { type: "url", id: targetUrl },
      parent: null,
      body: "Zero-Pinata fast-path scaling test comment",
      body_format: "plain_text",
      created_at: createdAtIso,
      nonce: "nonce_scaling_fast_001",
      client: "web:test",
    });
    const signed = signCanonicalComment(unsigned, kp);

    mockPrisma.protocolApp.findUnique.mockResolvedValue({
      id: "comment-protocol",
      allowedDomains: [],
      allowAgents: false,
      allowAnonymous: true,
      enabled: true,
    });
    mockPrisma.protocolThreadGate.findUnique.mockResolvedValue(null);
    mockPrisma.protocolComment.findUnique.mockResolvedValue(null);
    mockPrisma.protocolComment.create.mockImplementation(async ({ data }) => ({
      ...data,
      upvotes: 0,
      downvotes: 0,
      score: 0,
      hidden: false,
      deleted: false,
      commitmentStatus: "pending",
      createdAt: new Date(createdAtIso),
      updatedAt: new Date(createdAtIso),
    }));

    const startMs = performance.now();
    const result = await ingestSignedComment(signed, {
      appId: "comment-protocol",
    });
    const elapsedMs = performance.now() - startMs;

    expect(elapsedMs).toBeLessThan(50);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(mockPrisma.protocolIpfsBlob.upsert).not.toHaveBeenCalled();
    expect(isLocalCommentCid(result.cid)).toBe(true);
    expect(mockPrisma.protocolComment.create).toHaveBeenCalledTimes(1);
    const createdData = mockPrisma.protocolComment.create.mock.calls[0][0].data;
    expect(verifyCidHash(result.cid, createdData.cidHash)).toBe(true);
    expect(createdData.signedCreatedAt).toBe(createdAtIso);
  });

  it("2. Unified Redis routes all operations through Upstash REST over HTTP with 0 TCP sockets", async () => {
    process.env.UPSTASH_REDIS_REST_URL = "https://mock-upstash.upstash.io";
    process.env.UPSTASH_REDIS_REST_TOKEN = "mock-upstash-token";
    delete process.env.REDIS_URL;
    resetRedisClientForTests();

    const requests: Array<{ url: string; body: unknown; auth: string | null }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const headers = new Headers(init?.headers);
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      requests.push({ url, body, auth: headers.get("authorization") });
      if (url.endsWith("/pipeline")) {
        return new Response(
          JSON.stringify((body as unknown[]).map(() => ({ result: "OK" }))),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      const cmd = Array.isArray(body) ? String(body[0]).toUpperCase() : "";
      const result = cmd === "INCR" ? 1 : cmd === "GET" ? "cached-val" : "OK";
      return new Response(JSON.stringify({ result }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const redis = getRedis();
    expect(redis).not.toBeNull();
    expect(redis?.backend).toBe("upstash");

    await redis!.set("k:test", "v", "EX", 60, "NX");
    expect(await redis!.get("k:test")).toBe("cached-val");
    await bumpDomainCommentCount("dom_123");

    expect(requests.length).toBeGreaterThanOrEqual(3);
    expect(requests.every((r) => r.url.startsWith("https://mock-upstash.upstash.io"))).toBe(
      true,
    );
    expect(requests.every((r) => r.auth === "Bearer mock-upstash-token")).toBe(true);
    expect(requests[0].body).toEqual(["SET", "k:test", "v", "EX", "60", "NX"]);
  });

  it("3. reputation-snapshot handles 50,000 users via keyset pagination, 50 chunked 1k transactions, empty stored merkleProof, and on-demand RFC-6962 proofs", async () => {
    const TOTAL_USERS = 50_000;
    const allUsers = Array.from({ length: TOTAL_USERS }, (_, idx) => ({
      id: `u_${String(idx).padStart(6, "0")}`,
      username: `user_${idx}`,
      walletAddress: deterministicSolanaWallet(idx + 1),
      ethWalletAddress: null,
      karma: (idx % 100) + 1,
      protocolReputationScore: idx % 50,
      reputationMicroUsdc: BigInt((idx % 10) * 1_000_000),
      humanityVerified: idx % 3 === 0,
      humanityExpiresAt: null,
      gitcoinVerified: false,
      gitcoinExpiresAt: null,
      og69Verified: false,
    }));

    mockPrisma.reputationSnapshot.findUnique.mockResolvedValue(null);
    mockPrisma.user.findMany.mockImplementation(
      async (args: {
        take?: number;
        where?: { id?: { gt?: string } };
        cursor?: { id: string };
        skip?: number;
      }) => {
        const take = args.take ?? SNAPSHOT_USER_PAGE_SIZE;
        let start = 0;
        if (args.where?.id?.gt) {
          const gt = args.where.id.gt;
          const foundIdx = allUsers.findIndex((u) => u.id > gt);
          start = foundIdx >= 0 ? foundIdx : allUsers.length;
        } else if (args.cursor?.id) {
          const foundIdx = allUsers.findIndex((u) => u.id === args.cursor!.id);
          start = foundIdx >= 0 ? foundIdx + (args.skip ?? 0) : allUsers.length;
        }
        return allUsers.slice(start, start + take);
      },
    );
    mockPrisma.comment.groupBy.mockResolvedValue([]);
    mockPrisma.meme.groupBy.mockResolvedValue([]);
    mockPrisma.protocolComment.groupBy.mockResolvedValue([]);
    mockStreak.computeUserStreaksBatch.mockResolvedValue(new Map());

    mockArweave.uploadJsonToArweave.mockResolvedValue({
      arweaveTxId: "ArScale50kTxId0123456789_-AbCdEfGhIjKlMnOpQr",
      url: "https://arweave.net/ArScale50kTxId0123456789_-AbCdEfGhIjKlMnOpQr",
      byteLength: 2048,
    });
    mockCommitter.anchorSolanaMemo.mockResolvedValue({
      sig: "5Scale50kSolanaSig11111111111111111111111111",
      slot: 320_000_000,
    });

    // Mock Pinata batch manifest pin cleanly via fetch
    delete process.env.PINATA_JWT;
    delete process.env.TOPNEWS_SNAPSHOT_FEED_SECRET;
    delete process.env.L2_RANKING_SYNC_SECRET;

    const entryChunkSizes: number[] = [];
    const persistedEntries: Array<{
      leafIndex: number;
      leafHex: string;
      leafHash: string;
      merkleProof: unknown;
    }> = [];
    let txCount = 0;

    mockPrisma.reputationSnapshot.update.mockImplementation(async ({ data }) => ({
      id: "snap_50k",
      epochDate: "2026-12-28",
      epochYyyymmdd: 20261228,
      reputationRoot: capturedRoot,
      leafCount: TOTAL_USERS,
      totalKarma: BigInt(0),
      totalReputationMicroUsdc: BigInt(0),
      manifestCid: "bafy" + "a".repeat(59),
      manifestCidHash: "b".repeat(64),
      arweaveTxId: "ArScale50kTxId0123456789_-AbCdEfGhIjKlMnOpQr",
      solanaTxSig: "5Scale50kSolanaSig11111111111111111111111111",
      solanaSlot: BigInt(320_000_000),
      onChainSnapshotPda: null,
      status: data.status,
      createdAt: new Date("2026-12-28T07:55:00Z"),
    }));

    let capturedRoot = "";
    mockPrisma.$transaction.mockImplementation(
      async (fn: (tx: typeof mockPrisma) => Promise<unknown>) => {
        txCount += 1;
        const tx = {
          ...mockPrisma,
          reputationSnapshot: {
            ...mockPrisma.reputationSnapshot,
            create: vi.fn(async ({ data }) => {
              capturedRoot = String(data.reputationRoot);
              return {
                id: "snap_50k",
                ...data,
                createdAt: new Date("2026-12-28T07:55:00Z"),
              };
            }),
          },
          reputationSnapshotEntry: {
            ...mockPrisma.reputationSnapshotEntry,
            createMany: vi.fn(async ({ data, skipDuplicates }) => {
              expect(skipDuplicates).toBe(true);
              entryChunkSizes.push(data.length);
              for (const row of data) {
                expect(row.merkleProof).toEqual([]);
                persistedEntries.push({
                  leafIndex: row.leafIndex,
                  leafHex: row.leafHex,
                  leafHash: row.leafHash,
                  merkleProof: row.merkleProof,
                });
              }
              return { count: data.length };
            }),
          },
        };
        return fn(tx as unknown as typeof mockPrisma);
      },
    );

    const summary = await createAndAnchorReputationSnapshot("2026-12-28");

    expect(summary.leafCount).toBe(TOTAL_USERS);
    expect(summary.status).toBe("anchored");
    // 50,000 / 2,000 = 25 full pages + 1 final empty page = 26 keyset queries
    expect(mockPrisma.user.findMany).toHaveBeenCalledTimes(
      TOTAL_USERS / SNAPSHOT_USER_PAGE_SIZE + 1,
    );
    // 50,000 / 1,000 = 50 separate chunked entry transactions + 1 parent tx = 51 transactions
    expect(entryChunkSizes.length).toBe(TOTAL_USERS / SNAPSHOT_ENTRY_CHUNK_SIZE);
    expect(Math.max(...entryChunkSizes)).toBe(SNAPSHOT_ENTRY_CHUNK_SIZE);
    expect(txCount).toBe(TOTAL_USERS / SNAPSHOT_ENTRY_CHUNK_SIZE + 1);
    expect(persistedEntries.length).toBe(TOTAL_USERS);

    // Verify on-demand RFC-6962 proof reconstruction across leaf 0, 25,000, and 49,999
    for (const idx of [0, 25_000, TOTAL_USERS - 1]) {
      const entry = persistedEntries[idx];
      const proof = await resolveSnapshotEntryMerkleProof({
        snapshotId: "snap_50k",
        leafIndex: entry.leafIndex,
        leafHash: entry.leafHash,
        storedProof: [],
        expectedRoot: summary.reputationRoot,
        leafCount: TOTAL_USERS,
      });
      expect(proof.length).toBeGreaterThanOrEqual(15);
      const check = await verifyReputationLeafProofAsync(
        entry.leafHex,
        entry.leafIndex,
        proof,
        summary.reputationRoot,
        TOTAL_USERS,
      );
      expect(check.valid).toBe(true);
    }
  }, 30_000);

  it("4. Thread read route returns public CDN cache headers without Authorization and viewer-votes returns private per-user overlay", async () => {
    const targetHash = "a".repeat(64);
    mockPrisma.protocolComment.findMany.mockResolvedValue([]);
    mockPrisma.protocolComment.count.mockResolvedValue(0);

    const publicReq = new NextRequest(
      `https://www.commentprotocol.com/api/v1/thread/${targetHash}?appId=comment-protocol`,
      { method: "GET" },
    );
    const publicRes = await getThreadRoute(publicReq, {
      params: Promise.resolve({ targetHash }),
    });
    expect(publicRes.status).toBe(200);
    expect(publicRes.headers.get("cache-control")).toBe(
      "public, s-maxage=10, stale-while-revalidate=15",
    );

    const freshReq = new NextRequest(
      `https://www.commentprotocol.com/api/v1/thread/${targetHash}?appId=comment-protocol&fresh=1`,
      { method: "GET" },
    );
    const freshRes = await getThreadRoute(freshReq, {
      params: Promise.resolve({ targetHash }),
    });
    expect(freshRes.status).toBe(200);
    expect(freshRes.headers.get("cache-control")).toBe("private, no-store");

    mockApiAuth.getAuthedDbUser.mockResolvedValueOnce({
      id: "u_viewer",
      walletAddress: Keypair.generate().publicKey.toBase58(),
    });
    mockPrisma.protocolCommentVote.findMany.mockResolvedValueOnce([
      { commentId: "c_1", value: 1 },
      { commentId: "c_2", value: -1 },
    ]);

    const votesReq = new NextRequest(
      `https://www.commentprotocol.com/api/v1/thread/${targetHash}/viewer-votes?appId=comment-protocol`,
      {
        method: "GET",
        headers: { Authorization: "Bearer mock-ext-token" },
      },
    );
    const votesRes = await getViewerVotesRoute(votesReq, {
      params: Promise.resolve({ targetHash }),
    });
    expect(votesRes.status).toBe(200);
    expect(votesRes.headers.get("cache-control")).toBe("private, no-store");
    const votesBody = await votesRes.json();
    expect(votesBody.viewerVotedIds).toEqual(["c_1"]);
    expect(votesBody.viewerVotes).toEqual({ c_1: 1, c_2: -1 });
  });

  it("5. Wallet-aged negative cache prevents repeated RPC lookups for young wallets", async () => {
    const youngWallet = Keypair.generate().publicKey.toBase58();
    mockPrisma.user.findUnique.mockResolvedValue({
      humanityTier: 1,
      onChainProfilePda: null,
    });

    const rpcSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    await maybeBumpWalletAgedTier("u_young_1", youngWallet);
    await maybeBumpWalletAgedTier("u_young_1", youngWallet);

    expect(rpcSpy).toHaveBeenCalledTimes(1);
    expect(mockPrisma.user.updateMany).not.toHaveBeenCalled();
  });

  it("6. Structural invariants: embed ISR without embedId query/Privy, WP single-embed, extension CDN split, Prisma directUrl & scaling migration SQL", () => {
    const repoRoot = process.cwd();

    // Embed script: no embedId= in iframe URL, uses postMessage commentprotocol:init
    const embedJs = fs.readFileSync(path.join(repoRoot, "public/embed.js"), "utf8");
    expect(embedJs).not.toMatch(/embedId=/);
    expect(embedJs).toContain("commentprotocol:init");

    // Root layout & /embed/* free of PrivyProvider / Analytics
    const rootLayout = fs.readFileSync(path.join(repoRoot, "src/app/layout.tsx"), "utf8");
    expect(rootLayout).not.toContain("Providers");
    expect(rootLayout).not.toContain("Analytics");
    const embedHostPage = fs.readFileSync(
      path.join(repoRoot, "src/app/embed/[hostname]/page.tsx"),
      "utf8",
    );
    expect(embedHostPage).toContain("export const revalidate = 30");
    expect(embedHostPage).not.toContain("CommentThreadClient");

    // WordPress plugin: emits strictly ONE /embed.js script tag (no duplicate wp_enqueue_script)
    const wpPhp = fs.readFileSync(
      path.join(repoRoot, "integrations/wordpress/comment-protocol.php"),
      "utf8",
    );
    expect(wpPhp).not.toContain("wp_enqueue_script");
    const embedJsTagMatches = wpPhp.match(/\/embed\.js/g) ?? [];
    expect(embedJsTagMatches.length).toBe(1);

    // Prisma schema directUrl + scaling indexes + partial/functional migration SQL
    const schema = fs.readFileSync(path.join(repoRoot, "prisma/schema.prisma"), "utf8");
    expect(schema).toContain('directUrl = env("DIRECT_URL")');
    expect(schema).toContain("@@index([authorWallet])");
    expect(schema).toContain("@@index([fromWallet])");
    expect(schema).toContain("@@index([epochDate])");
    expect(schema).toContain("@@index([status, createdAt])");
    expect(schema).toContain("@@index([domainId, createdAt])");

    const migrationSql = fs.readFileSync(
      path.join(
        repoRoot,
        "prisma/migrations/20261228150000_scaling_indexes_and_direct_url/migration.sql",
      ),
      "utf8",
    );
    expect(migrationSql).toContain("PrizePool_positive_balance_idx");
    expect(migrationSql).toContain("User_ethWalletAddress_lower_idx");
    expect(migrationSql).toContain('LOWER("ethWalletAddress")');

    // Extension repo CDN split (if sibling repo is present)
    const extClientPath = path.resolve(
      repoRoot,
      "../comment-protocol-extensions/src/lib/protocol-v1/client.ts",
    );
    const extApiPath = path.resolve(
      repoRoot,
      "../comment-protocol-extensions/src/lib/comment-protocol-api.ts",
    );
    if (fs.existsSync(extClientPath) && fs.existsSync(extApiPath)) {
      const extClient = fs.readFileSync(extClientPath, "utf8");
      expect(extClient).toContain("/viewer-votes");
      const extApi = fs.readFileSync(extApiPath, "utf8");
      expect(extApi).not.toMatch(/\/summary\?url=/);
    }
  });

  it("7. distributeAllEligiblePools supports resumable cursor pagination without 300s timeout", async () => {
    const allPools = [
      { id: "pool_01", topicType: "domain", topicKey: "a.com" },
      { id: "pool_02", topicType: "domain", topicKey: "b.com" },
      { id: "pool_03", topicType: "domain", topicKey: "c.com" },
      { id: "pool_04", topicType: "domain", topicKey: "d.com" },
      { id: "pool_05", topicType: "domain", topicKey: "e.com" },
    ];

    mockPrisma.prizePool.findMany.mockImplementation(
      async (args: { where?: { id?: { gt?: string } }; take?: number }) => {
        const gt = args.where?.id?.gt;
        const filtered = gt ? allPools.filter((p) => p.id > gt) : allPools;
        return filtered.slice(0, args.take ?? filtered.length);
      },
    );
    mockPrisma.prizePool.count.mockImplementation(
      async (args: { where?: { id?: { gt?: string } } }) => {
        const gt = args.where?.id?.gt;
        return (gt ? allPools.filter((p) => p.id > gt) : allPools).length;
      },
    );
    mockPrisma.reputationSnapshot.findUnique.mockResolvedValue(null);
    mockPrisma.prizePool.findUnique.mockResolvedValue(null);

    const batch1 = await distributeAllEligiblePools({
      epochDate: "2026-12-28",
      batchSize: 2,
    });
    expect(batch1.processedCount).toBe(2);
    expect(batch1.hasMore).toBe(true);
    expect(batch1.nextCursorPoolId).toBe("pool_02");
    expect(batch1.remainingCount).toBe(3);

    const batch2 = await distributeAllEligiblePools({
      epochDate: "2026-12-28",
      cursorPoolId: batch1.nextCursorPoolId,
      batchSize: 2,
    });
    expect(batch2.processedCount).toBe(2);
    expect(batch2.hasMore).toBe(true);
    expect(batch2.nextCursorPoolId).toBe("pool_04");
    expect(batch2.remainingCount).toBe(1);

    const batch3 = await distributeAllEligiblePools({
      epochDate: "2026-12-28",
      cursorPoolId: batch2.nextCursorPoolId,
      batchSize: 2,
    });
    expect(batch3.processedCount).toBe(1);
    expect(batch3.hasMore).toBe(false);
    expect(batch3.nextCursorPoolId).toBeNull();
    expect(batch3.remainingCount).toBe(0);
  });
});
