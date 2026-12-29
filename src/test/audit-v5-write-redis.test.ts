import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";
import { Keypair } from "@solana/web3.js";
import bs58 from "bs58";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockIoRedisInstances = vi.hoisted(() => [] as Array<{
  url: string;
  options: Record<string, unknown>;
  disconnect: ReturnType<typeof vi.fn>;
  on: ReturnType<typeof vi.fn>;
  get: ReturnType<typeof vi.fn>;
  set: ReturnType<typeof vi.fn>;
  eval: ReturnType<typeof vi.fn>;
  multi: ReturnType<typeof vi.fn>;
  pipeline: ReturnType<typeof vi.fn>;
}>);

vi.mock("ioredis", () => {
  class MockRedis {
    url: string;
    options: Record<string, unknown>;
    disconnect = vi.fn();
    on = vi.fn();
    get = vi.fn(async () => null);
    mget = vi.fn(async (...keys: string[]) => keys.map(() => null));
    set = vi.fn(async () => "OK");
    del = vi.fn(async () => 1);
    incr = vi.fn(async () => 1);
    expire = vi.fn(async () => 1);
    eval = vi.fn(async () => 1);
    ping = vi.fn(async () => "PONG");
    pipeline = vi.fn(() => ({
      get: vi.fn().mockReturnThis(),
      set: vi.fn().mockReturnThis(),
      del: vi.fn().mockReturnThis(),
      incr: vi.fn().mockReturnThis(),
      expire: vi.fn().mockReturnThis(),
      exec: vi.fn(async () => []),
    }));
    multi = vi.fn(() => ({
      get: vi.fn().mockReturnThis(),
      set: vi.fn().mockReturnThis(),
      del: vi.fn().mockReturnThis(),
      incr: vi.fn().mockReturnThis(),
      expire: vi.fn().mockReturnThis(),
      exec: vi.fn(async () => [
        [null, 1],
        [null, 1],
      ]),
    }));

    constructor(url: string, options: Record<string, unknown>) {
      this.url = url;
      this.options = options;
      mockIoRedisInstances.push(this);
    }
  }
  return { default: MockRedis };
});

vi.mock("node:dns/promises", () => ({
  lookup: vi.fn(async () => [{ address: "93.184.216.34", family: 4 }]),
}));

const mockPrisma = vi.hoisted(() => ({
  user: {
    findUnique: vi.fn(),
    findMany: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
  },
  comment: {
    groupBy: vi.fn(async () => []),
  },
  commentVote: {
    groupBy: vi.fn(async () => []),
  },
  memeVote: {
    groupBy: vi.fn(async () => []),
  },
  meme: {
    findMany: vi.fn(async () => []),
  },
  domainSponsor: {
    groupBy: vi.fn(async () => []),
  },
  userWalletLedger: {
    groupBy: vi.fn(async () => []),
  },
  prizePoolEarning: {
    groupBy: vi.fn(async () => []),
  },
  prizePoolDonation: {
    groupBy: vi.fn(async () => []),
  },
  protocolApp: {
    findUnique: vi.fn(),
  },
  protocolThreadGate: {
    findUnique: vi.fn(),
  },
  protocolComment: {
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    findMany: vi.fn(),
    create: vi.fn(),
    updateMany: vi.fn(),
    groupBy: vi.fn(async () => []),
  },
  protocolCommentVote: {
    findFirst: vi.fn(async () => null),
    findMany: vi.fn(async () => []),
    updateMany: vi.fn(async () => ({ count: 0 })),
    groupBy: vi.fn(async () => []),
  },
  protocolStakedClaim: {
    findFirst: vi.fn(async () => null),
  },
  protocolCommentTip: {
    count: vi.fn(async () => 0),
    groupBy: vi.fn(async () => []),
  },
  protocolCommunityNote: {
    findFirst: vi.fn(async () => null),
  },
  protocolModerationAction: {
    findMany: vi.fn(async () => []),
    updateMany: vi.fn(async () => ({ count: 0 })),
  },
  protocolIpfsBlob: {
    findUnique: vi.fn(),
    findMany: vi.fn(async () => []),
    upsert: vi.fn(),
  },
  protocolBatch: {
    upsert: vi.fn(),
  },
  protocolActionBatch: {
    upsert: vi.fn(),
  },
  extensionAuthCode: {
    create: vi.fn(),
    updateMany: vi.fn(),
    findUnique: vi.fn(),
    deleteMany: vi.fn(),
  },
  $queryRaw: vi.fn(),
  $executeRaw: vi.fn(),
  $transaction: vi.fn(),
}));

const mockArweave = vi.hoisted(() => ({
  uploadJsonToArweave: vi.fn(),
  arweaveTxUrl: vi.fn((txId: string) => `https://arweave.net/${txId}`),
  fetchWithSafeGatewayRedirects: vi.fn(),
  fetchJsonFromArweaveDetailed: vi.fn(),
  isValidArweaveTxId: vi.fn((id: string) => /^[A-Za-z0-9_-]{43}$/.test(id)),
}));

const mockLlm = vi.hoisted(() => ({
  tryLlmTargetSummary: vi.fn(),
}));

const mockAuthUser = vi.hoisted(() => ({
  getAuthedPrivyUser: vi.fn(),
  getAuthedDbUser: vi.fn(),
  isExtensionBearerRejected: vi.fn(() => false),
  extensionBearerRejectedResponse: vi.fn(),
}));

const mockPrivyUsersApi = vi.hoisted(() => ({
  getByEmailAddress: vi.fn(),
  search: vi.fn(),
  getByWalletAddress: vi.fn(),
  _get: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({ prisma: mockPrisma }));
vi.mock("@/lib/protocol/arweave", () => mockArweave);
vi.mock("@/lib/protocol/intelligence-llm", () => mockLlm);
vi.mock("@/lib/auth-user", () => mockAuthUser);
vi.mock("@privy-io/node", () => ({
  PrivyClient: class MockPrivyClient {
    users() {
      return mockPrivyUsersApi;
    }
    utils() {
      return { auth: () => ({ verifyAuthToken: vi.fn() }) };
    }
  },
}));

import {
  buildSignatureMessage,
  buildUnsignedComment,
  computeContentAddressedCommentId,
} from "@/lib/protocol/canonical-comment";
import type { CanonicalCommentV1 } from "@/lib/protocol/constants";
import * as ipfs from "@/lib/protocol/ipfs";
import { ingestSignedComment } from "@/lib/protocol/service";
import {
  MAX_BATCH_MANIFEST_BYTES,
  chunkCommentsByManifestByteBudget,
  processPendingActionBatches,
  processPendingCommitsWithDetails,
} from "@/lib/protocol/committer";
import {
  _clearForceIncludeRetryTrackersForTests,
  _recordForceIncludeRetryForTests,
  prepareForceIncludePayload,
} from "@/lib/protocol/force-include";
import { buildPoolTallyWitness } from "@/lib/protocol/risc0-prover";
import {
  getRedis,
  isRedisEnvConfiguredButInvalid,
  redisIncrWithExpire,
  resetRedisClientForTests,
} from "@/lib/redis";
import { checkRateLimit } from "@/lib/rate-limit";
import {
  checkWalletAgedOnChainDetailed,
  clearWalletAgedNegativeCacheForTests,
  maybeBumpWalletAgedTier,
} from "@/lib/protocol/wallet-aged-tier";
import {
  findPrivyDidByWalletDetailed,
  findPrivyDidsByEmailDetailed,
} from "@/lib/privy";
import {
  _clearIntelligenceCachesForTests,
  buildIntelligenceCacheKeys,
  getTargetIntelligence,
} from "@/lib/protocol/intelligence";
import { clearBadgeCaches, computeAuthorBadgeSummariesBatch } from "@/lib/badges";
import { clearStreakCache, computeUserStreaksBatch } from "@/lib/streak";
import { buildExtensionSessionPopMessage } from "@/lib/extension-session";
import { GET as getProofRoute } from "@/app/api/v1/comment/[commentId]/proof/route";
import { POST as postResolveHandlesRoute } from "@/app/api/v1/users/resolve-handles/route";
import { POST as postVerifyProofRoute } from "@/app/api/v1/pools/verify-proof/route";
import { POST as postExtensionSessionRoute } from "@/app/api/v1/extension/session/route";

const ED25519_PKCS8_PREFIX = Buffer.from(
  "302e020100300506032b657004220420",
  "hex",
);

function signBytes(payload: string, kp: Keypair): string {
  const seed = Buffer.from(kp.secretKey.slice(0, 32));
  const privateKey = crypto.createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]),
    format: "der",
    type: "pkcs8",
  });
  return bs58.encode(crypto.sign(null, Buffer.from(payload, "utf8"), privateKey));
}

function makeSignedComment(
  kp: Keypair,
  overrides?: Partial<CanonicalCommentV1> & { extraTarget?: Record<string, unknown> },
): CanonicalCommentV1 {
  const createdAt = overrides?.created_at ?? new Date().toISOString();
  const unsigned = buildUnsignedComment({
    author: kp.publicKey.toBase58(),
    target: { type: "url", id: "https://example.com/article" },
    parent: overrides?.parent ?? null,
    body: overrides?.body ?? "Audit v5 canonical comment body",
    body_format: overrides?.body_format ?? "plain_text",
    created_at: createdAt,
    nonce: overrides?.nonce ?? `nonce_${crypto.randomBytes(6).toString("hex")}`,
    client: overrides?.client ?? "web:test",
    title: overrides?.title,
    language: overrides?.language,
    app_context: overrides?.app_context,
  });
  const base: Record<string, unknown> = {
    ...unsigned,
    ...(overrides?.comment_kind !== undefined ? { comment_kind: overrides.comment_kind } : {}),
    ...(overrides?.agent_did !== undefined ? { agent_did: overrides.agent_did } : {}),
  };
  if (overrides?.extraTarget) {
    base.target = { ...(base.target as Record<string, unknown>), ...overrides.extraTarget };
  }
  const sig = signBytes(
    buildSignatureMessage(base as Omit<CanonicalCommentV1, "signature">),
    kp,
  );
  return { ...(base as Omit<CanonicalCommentV1, "signature">), signature: sig };
}

describe("Audit v5 Remediation — Track 1 (Write Path, Redis & DB)", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.clearAllMocks();
    mockIoRedisInstances.length = 0;
    process.env = { ...originalEnv };
    delete process.env.UPSTASH_REDIS_REST_URL;
    delete process.env.UPSTASH_REDIS_REST_TOKEN;
    delete process.env.REDIS_URL;
    resetRedisClientForTests();
    clearWalletAgedNegativeCacheForTests();
    _clearIntelligenceCachesForTests();
    clearBadgeCaches();
    clearStreakCache();
    _clearForceIncludeRetryTrackersForTests();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.env = { ...originalEnv };
    resetRedisClientForTests();
  });

  // ---------------------------------------------------------------------------
  // C-1: Lossless canonicalExtrasJson + reconstruction + ID verification
  // ---------------------------------------------------------------------------
  describe("C-1: Lossless canonical comment reconstruction & ID verification", () => {
    it("returns null extras for standard 12-field comments and losslessly round-trips optional/falsy/extra fields", () => {
      const kp = Keypair.generate();
      const standard = makeSignedComment(kp);
      expect(ipfs.extractCanonicalExtras(standard)).toBeNull();
      expect(ipfs.serializeCanonicalExtras(standard)).toBeNull();

      const rich = makeSignedComment(kp, {
        title: "",
        language: "en",
        app_context: { board: "tech", pinned: false },
        comment_kind: "human",
        agent_did: "  did:example:untrimmed  ",
        extraTarget: { version: 2 },
      });
      const expectedId = computeContentAddressedCommentId(rich);
      const localCid = ipfs.computeLocalCommentCid(rich).cid;
      const extrasJson = ipfs.serializeCanonicalExtras(rich);
      expect(extrasJson).not.toBeNull();

      const reconstructed = ipfs.reconstructCanonicalComment({
        authorWallet: rich.author,
        targetType: rich.target.type,
        targetId: rich.target.id,
        targetHash: rich.target_hash,
        parentId: rich.parent,
        body: rich.body,
        bodyFormat: rich.body_format,
        signedCreatedAt: rich.created_at,
        createdAt: new Date(rich.created_at),
        nonce: rich.nonce,
        client: rich.client,
        signature: rich.signature,
        commentKind: "human",
        agentDid: null,
        canonicalExtrasJson: extrasJson,
      });

      expect(computeContentAddressedCommentId(reconstructed)).toBe(expectedId);
      expect(ipfs.verifyCanonicalCommentIdentity(expectedId, localCid, reconstructed)).toBe(true);
      expect(reconstructed.title).toBe("");
      expect(reconstructed.language).toBe("en");
      expect(reconstructed.comment_kind).toBe("human");
      expect(reconstructed.agent_did).toBe("  did:example:untrimmed  ");
      expect((reconstructed.target as Record<string, unknown>).version).toBe(2);
    });

    it("persists canonicalExtrasJson in ingestSignedComment only when non-standard fields exist", async () => {
      const kp = Keypair.generate();
      mockPrisma.protocolApp.findUnique.mockResolvedValue({ id: "comment-protocol" });
      mockPrisma.protocolThreadGate.findUnique.mockResolvedValue(null);
      mockPrisma.protocolComment.findFirst.mockResolvedValue(null);
      mockPrisma.protocolComment.create.mockImplementation(async ({ data }) => ({
        id: data.id,
      }));

      const standard = makeSignedComment(kp);
      await ingestSignedComment(standard, { appId: "comment-protocol" });
      expect(mockPrisma.protocolComment.create.mock.calls[0][0].data.canonicalExtrasJson).toBeUndefined();

      const withExtras = makeSignedComment(kp, {
        title: "Headline Title",
        language: "es",
        comment_kind: "human",
      });
      await ingestSignedComment(withExtras, { appId: "comment-protocol" });
      const createdExtras = mockPrisma.protocolComment.create.mock.calls[1][0].data.canonicalExtrasJson;
      expect(typeof createdExtras).toBe("string");
      expect(createdExtras).toContain("Headline Title");
    });

    it("refuses to serve or immutably cache a corrupted reconstructed object in /proof", async () => {
      const kp = Keypair.generate();
      const signed = makeSignedComment(kp, { title: "Original Signed Title" });
      const id = computeContentAddressedCommentId(signed);
      const { cid, cidHash } = ipfs.computeLocalCommentCid(signed);

      // Simulate a legacy row missing canonicalExtrasJson so reconstruction drops `title`
      mockPrisma.protocolComment.findUnique.mockResolvedValue({
        id,
        cid,
        cidHash,
        authorWallet: signed.author,
        targetType: signed.target.type,
        targetId: signed.target.id,
        targetHash: signed.target_hash,
        parentId: signed.parent,
        body: signed.body,
        bodyFormat: signed.body_format,
        signedCreatedAt: signed.created_at,
        createdAt: new Date(signed.created_at),
        nonce: signed.nonce,
        client: signed.client,
        signature: signed.signature,
        commentKind: "human",
        agentDid: null,
        canonicalExtrasJson: null, // <-- corrupted/missing extras!
        hidden: false,
        commitmentStatus: "committed",
        merkleRoot: "a".repeat(64),
        merkleProof: [],
        source: "api",
        protocolBatch: null,
      });

      const req = new NextRequest(`https://www.commentprotocol.com/api/v1/comment/${id}/proof`);
      const res = await getProofRoute(req, { params: Promise.resolve({ commentId: id }) });
      const json = (await res.json()) as { object: unknown };
      expect(res.status).toBe(200);
      expect(json.object).toBeNull();
      expect(res.headers.get("cache-control")).not.toContain("immutable");
    });

    it("committer refuses to embed a corrupted content-addressed comment into a batch manifest", async () => {
      const kp = Keypair.generate();
      const signed = makeSignedComment(kp, { title: "Dropped Title" });
      const id = computeContentAddressedCommentId(signed);
      const { cid, cidHash } = ipfs.computeLocalCommentCid(signed);

      // Provide a fallback committer keypair so commitAppBatch attempts manifest construction
      const committerKp = Keypair.generate();
      process.env.COMMITTER_KEYPAIR = JSON.stringify(Array.from(committerKp.secretKey));
      mockPrisma.protocolComment.updateMany.mockResolvedValue({ count: 1 });
      mockPrisma.protocolComment.findMany
        .mockResolvedValueOnce([
          {
            id,
            appId: "comment-protocol",
            targetType: signed.target.type,
            targetId: signed.target.id,
            targetHash: signed.target_hash,
            parentId: signed.parent,
            cidHash,
            authorWallet: signed.author,
            cid,
            body: signed.body,
            bodyFormat: signed.body_format,
            signature: signed.signature,
            nonce: signed.nonce,
            client: signed.client,
            commentKind: "human",
            agentDid: null,
            signedCreatedAt: signed.created_at,
            canonicalExtrasJson: null, // missing extras -> content ID mismatch!
            arweaveTxId: null,
            createdAt: new Date(signed.created_at),
          },
        ])
        .mockResolvedValue([]);
      mockPrisma.$queryRaw.mockResolvedValueOnce([{ id }]);
      mockPrisma.protocolCommentVote.findMany.mockResolvedValue([]);
      mockPrisma.protocolModerationAction.findMany.mockResolvedValue([]);

      const result = await processPendingCommitsWithDetails(10);
      expect(result.batches).toHaveLength(1);
      expect(result.batches[0].status).toBe("failed");
      expect(result.batches[0].error).toContain("Content-addressed comment ID mismatch");
    });
  });

  // ---------------------------------------------------------------------------
  // C-2: Force-Include public DA guard & overrideCid parity
  // ---------------------------------------------------------------------------
  describe("C-2: force-include public DA enforcement & overrideCid parity", () => {
    it("omits local cpv1_ CID from Solana memo when Arweave succeeds", async () => {
      const kp = Keypair.generate();
      const signed = makeSignedComment(kp);
      mockPrisma.protocolApp.findUnique.mockResolvedValue({ id: "extension" });
      mockPrisma.protocolComment.findFirst.mockResolvedValue(null);
      const arTxId = "A".repeat(43);
      mockArweave.uploadJsonToArweave.mockResolvedValue({
        arweaveTxId: arTxId,
        url: `https://arweave.net/${arTxId}`,
        byteLength: 512,
      });

      const prepared = await prepareForceIncludePayload({
        kind: "comment",
        appId: "extension",
        comment: signed,
      });
      const memo = JSON.parse(prepared.memoText) as Record<string, unknown>;
      expect(memo.ar).toBe(arTxId);
      expect(memo.cid).toBeUndefined();
      expect(prepared.cid).toBeNull();
    });

    it("falls back to external IPFS pin when Arweave fails, and throws if both fail (zero-DA refusal)", async () => {
      const kp = Keypair.generate();
      const signed = makeSignedComment(kp);
      mockPrisma.protocolApp.findUnique.mockResolvedValue({ id: "extension" });
      mockPrisma.protocolComment.findFirst.mockResolvedValue(null);
      mockArweave.uploadJsonToArweave.mockResolvedValue(null);

      // 1) External Pinata succeeds -> public CID in memo
      const publicCid = "QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG";
      const pinSpy = vi.spyOn(ipfs, "pinCommentObject").mockResolvedValueOnce({
        cid: publicCid,
        cidHash: crypto.createHash("sha256").update(publicCid).digest("hex"),
        uri: `ipfs://${publicCid}`,
      });

      const prepared = await prepareForceIncludePayload({
        kind: "comment",
        appId: "extension",
        comment: signed,
      });
      expect(pinSpy).toHaveBeenCalledWith(expect.objectContaining({ signature: signed.signature }));
      const memo = JSON.parse(prepared.memoText) as Record<string, unknown>;
      expect(memo.cid).toBe(publicCid);
      expect(memo.ar).toBeUndefined();

      // 2) Both Arweave and external IPFS return synthetic/null -> MUST THROW
      pinSpy.mockResolvedValueOnce({
        cid: `bafy${"a".repeat(59)}`,
        cidHash: "b".repeat(64),
        uri: `ipfs://bafy${"a".repeat(59)}`,
      });
      await expect(
        prepareForceIncludePayload({
          kind: "comment",
          appId: "extension",
          comment: signed,
        }),
      ).rejects.toThrow(/public Arweave or IPFS data availability/i);
    });

    it("ingestSignedComment preserves verified public overrideCid only for solana_force_include", async () => {
      const kp = Keypair.generate();
      const publicCid = "QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG";
      const expectedCidHash = crypto.createHash("sha256").update(publicCid).digest("hex");

      mockPrisma.protocolApp.findUnique.mockResolvedValue({ id: "extension" });
      mockPrisma.protocolThreadGate.findUnique.mockResolvedValue(null);
      mockPrisma.protocolComment.findFirst.mockResolvedValue(null);
      mockPrisma.protocolComment.create.mockImplementation(async ({ data }) => ({ id: data.id }));

      const c1 = makeSignedComment(kp);
      const r1 = await ingestSignedComment(c1, {
        appId: "extension",
        source: "solana_force_include",
        overrideCid: publicCid,
      });
      expect(r1.cid).toBe(publicCid);
      expect(mockPrisma.protocolComment.create.mock.calls[0][0].data.cidHash).toBe(expectedCidHash);

      // Regular API ingest ignores overrideCid
      const c2 = makeSignedComment(kp);
      const r2 = await ingestSignedComment(c2, {
        appId: "extension",
        source: "api",
        overrideCid: publicCid,
      });
      expect(ipfs.isLocalCommentCid(r2.cid)).toBe(true);
    });
  });

  // ---------------------------------------------------------------------------
  // H-1: Batch manifest 1.5 MiB sub-chunking
  // ---------------------------------------------------------------------------
  describe("H-1: Batch manifest byte-budget sub-chunking", () => {
    it("chunks pending comments so every sub-batch stays within MAX_BATCH_MANIFEST_BYTES", () => {
      const kp = Keypair.generate();
      const bigBody = "A".repeat(3_800);
      const rows = Array.from({ length: 500 }, (_, i) => {
        const s = makeSignedComment(kp, { body: bigBody, nonce: `n_${i}` });
        const id = computeContentAddressedCommentId(s);
        const { cid, cidHash } = ipfs.computeLocalCommentCid(s);
        return {
          id,
          appId: "comment-protocol",
          targetType: s.target.type,
          targetId: s.target.id,
          targetHash: s.target_hash,
          parentId: null,
          cidHash,
          authorWallet: s.author,
          cid,
          body: s.body,
          bodyFormat: s.body_format,
          signature: s.signature,
          nonce: s.nonce,
          client: s.client,
          commentKind: "human",
          agentDid: null,
          signedCreatedAt: s.created_at,
          canonicalExtrasJson: null,
          arweaveTxId: null,
          createdAt: new Date(s.created_at),
        };
      });

      const chunks = chunkCommentsByManifestByteBudget(rows, MAX_BATCH_MANIFEST_BYTES);
      expect(chunks.length).toBeGreaterThan(1);
      expect(chunks.reduce((sum, c) => sum + c.length, 0)).toBe(rows.length);

      for (const chunk of chunks) {
        const manifestBytes = Buffer.byteLength(
          JSON.stringify({
            version: 1,
            schema: "comment-protocol-batch-manifest.v1",
            appId: "comment-protocol",
            leafCount: chunk.length,
            leaves: chunk.map((r, idx) => ({
              leafIndex: idx,
              commentId: r.id,
              cid: r.cid,
              cidHash: r.cidHash,
              comment: ipfs.reconstructCanonicalComment(r),
            })),
          }),
          "utf8",
        );
        expect(manifestBytes).toBeLessThanOrEqual(MAX_BATCH_MANIFEST_BYTES);
      }
    });
  });

  // ---------------------------------------------------------------------------
  // H-2: ZK Tally witness guest 11-field plain_text ID guard
  // ---------------------------------------------------------------------------
  describe("H-2: ZK Tally witness admission checks guest 11-field plain_text ID", () => {
    it("admits standard plain_text comments and skips markdown / extra-field comments", async () => {
      const kp = Keypair.generate();
      const createdAt = "2026-12-28T12:00:00Z";
      const validPlain = makeSignedComment(kp, {
        created_at: createdAt,
        body: "Standard plain_text comment",
        body_format: "plain_text",
      });
      const markdownComment = makeSignedComment(kp, {
        created_at: createdAt,
        body: "**Markdown** comment",
        body_format: "markdown",
      });
      const extraFieldComment = makeSignedComment(kp, {
        created_at: createdAt,
        body: "Plain text with title extra",
        body_format: "plain_text",
        title: "Extra Title Field",
      });

      const toDbRow = (s: CanonicalCommentV1) => {
        const id = computeContentAddressedCommentId(s);
        const { cid, cidHash } = ipfs.computeLocalCommentCid(s);
        return {
          id,
          cid,
          cidHash,
          authorWallet: s.author,
          targetType: s.target.type,
          targetId: s.target.id,
          targetHash: s.target_hash,
          parentId: s.parent,
          body: s.body,
          bodyFormat: s.body_format,
          signedCreatedAt: s.created_at,
          createdAt: new Date(s.created_at),
          nonce: s.nonce,
          client: s.client,
          signature: s.signature,
          hidden: false,
          authorDeletedAt: null,
          deletePayloadJson: null,
          votes: [],
        };
      };

      const validRow = toDbRow(validPlain);
      mockPrisma.protocolComment.findMany.mockResolvedValueOnce([
        validRow,
        toDbRow(markdownComment),
        toDbRow(extraFieldComment),
      ]);

      const witness = await buildPoolTallyWitness({
        epochDate: "2026-12-28",
        topicType: "domain",
        topicKey: "example.com",
        since: new Date("2026-12-28T08:00:00Z"),
        until: new Date("2026-12-29T08:00:00Z"),
      });

      expect(witness).not.toBeNull();
      expect(witness!.comments).toHaveLength(1);
      expect(witness!.comments[0].comment_id).toBe(validRow.id);
    });
  });

  // ---------------------------------------------------------------------------
  // H-9 (ipfs.ts): Pinata raw file upload & timeout
  // ---------------------------------------------------------------------------
  describe("H-9 (ipfs.ts): Pinata raw blob upload & timeout", () => {
    it("uses pinFileToIPFS FormData Blob when rawFileUpload=true or payload > 512 KiB, and pinJSONToIPFS for small payloads", async () => {
      process.env.IPFS_PINATA_JWT = "test-jwt-token";
      const calls: Array<{ url: string; body: unknown }> = [];
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        calls.push({ url: String(input), body: init?.body });
        return new Response(
          JSON.stringify({ IpfsHash: "QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      });

      // Small payload -> pinJSONToIPFS with pre-serialized JSON string (no triple parse/stringify)
      await ipfs.pinJsonObject("small-test", { hello: "world" }, { timeoutMs: 15_000 });
      expect(calls[0].url).toBe("https://api.pinata.cloud/pinning/pinJSONToIPFS");
      expect(typeof calls[0].body).toBe("string");
      expect(JSON.parse(calls[0].body as string)).toEqual({
        pinataContent: { hello: "world" },
        pinataMetadata: { name: "small-test" },
      });

      // Explicit rawFileUpload -> pinFileToIPFS with FormData Blob
      await ipfs.pinJsonObject(
        "snapshot-test",
        { leaves: [1, 2, 3] },
        { rawFileUpload: true, label: "custom-snapshot", timeoutMs: 75_000 },
      );
      expect(calls[1].url).toBe("https://api.pinata.cloud/pinning/pinFileToIPFS");
      expect(calls[1].body).toBeInstanceOf(FormData);

      // Oversized payload > 512 KiB -> automatically switches to pinFileToIPFS
      await ipfs.pinJsonObject("large-auto", { blob: "x".repeat(600 * 1024) });
      expect(calls[2].url).toBe("https://api.pinata.cloud/pinning/pinFileToIPFS");
      expect(calls[2].body).toBeInstanceOf(FormData);
    });
  });

  // ---------------------------------------------------------------------------
  // H-3 & L-1 (redis.ts): ioredis cold-start options, disconnect on switch, atomic MULTI fallback
  // ---------------------------------------------------------------------------
  describe("H-3 & L-1: Redis ioredis options, disconnect on config switch & atomic MULTI fallback", () => {
    it("configures ioredis without lazyConnect+enableOfflineQueue:false conflict and disconnects on switch", () => {
      process.env.REDIS_URL = "redis://localhost:6379/0";
      const r1 = getRedis();
      expect(r1?.backend).toBe("ioredis");
      expect(mockIoRedisInstances).toHaveLength(1);
      expect(mockIoRedisInstances[0].options.lazyConnect).toBe(false);
      expect(mockIoRedisInstances[0].options.enableOfflineQueue).toBe(true);
      expect(mockIoRedisInstances[0].options.commandTimeout).toBe(1_000);

      // Switch configKey -> prior ioredis instance MUST be disconnected
      process.env.REDIS_URL = "redis://localhost:6379/1";
      const r2 = getRedis();
      expect(r2?.backend).toBe("ioredis");
      expect(mockIoRedisInstances[0].disconnect).toHaveBeenCalledTimes(1);
      expect(mockIoRedisInstances).toHaveLength(2);
    });

    it("falls back atomically to MULTI (/multi-exec) when EVAL fails in redisIncrWithExpire", async () => {
      process.env.UPSTASH_REDIS_REST_URL = "https://mock-upstash.upstash.io";
      process.env.UPSTASH_REDIS_REST_TOKEN = "token-123";
      resetRedisClientForTests();

      const endpoints: string[] = [];
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        const url = String(input);
        endpoints.push(url);
        if (url.endsWith("/multi-exec")) {
          return new Response(JSON.stringify([{ result: 3 }, { result: 1 }]), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        // Fail EVAL to trigger atomic MULTI fallback
        return new Response(JSON.stringify({ error: "ERR eval disabled" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      });

      const count = await redisIncrWithExpire("test:atomic:counter", 60);
      expect(count).toBe(3);
      expect(endpoints).toContain("https://mock-upstash.upstash.io/multi-exec");
    });
  });

  // ---------------------------------------------------------------------------
  // H-4: Negative cache poisoning guards
  // ---------------------------------------------------------------------------
  describe("H-4: Tri-state lookups & deterministic allowlist prevent negative cache poisoning", () => {
    it("wallet-aged-tier does NOT cache negative result on Helius 429/5xx transient error", async () => {
      const kp = Keypair.generate();
      const wallet = kp.publicKey.toBase58();
      mockPrisma.user.findUnique.mockResolvedValue({
        humanityTier: 1,
        onChainProfilePda: null,
      });
      mockPrisma.user.updateMany.mockResolvedValue({ count: 1 });

      // 1) Transient 429 from Helius
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        new Response("rate limited", { status: 429 }),
      );
      const transient = await checkWalletAgedOnChainDetailed(wallet, "https://rpc.example.com");
      expect(transient.status).toBe("transient_error");

      fetchSpy.mockResolvedValueOnce(new Response("rate limited", { status: 429 }));
      await maybeBumpWalletAgedTier("user_1", wallet);
      expect(mockPrisma.user.updateMany).not.toHaveBeenCalled();

      // 2) Next call succeeds -> MUST NOT have been poisoned by 6h negative cache!
      const oldBlockTime = Math.floor((Date.now() - 45 * 24 * 60 * 60 * 1000) / 1000);
      fetchSpy.mockResolvedValueOnce(
        new Response(
          JSON.stringify({ result: { data: [{ signature: "sig", blockTime: oldBlockTime, err: null }] } }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
      await maybeBumpWalletAgedTier("user_1", wallet);
      expect(mockPrisma.user.updateMany).toHaveBeenCalledTimes(1);
    });

    it("privy tri-state lookups distinguish transient_error vs not_found, and resolve-handles skips caching transient errors", async () => {
      process.env.NEXT_PUBLIC_PRIVY_APP_ID = "app_test";
      process.env.PRIVY_APP_SECRET = "secret_test";
      process.env.L2_RANKING_SYNC_SECRET = "a".repeat(32);

      mockPrivyUsersApi.getByEmailAddress.mockRejectedValueOnce(new Error("503 Service Unavailable"));
      mockPrivyUsersApi.search.mockRejectedValueOnce(new Error("503 Service Unavailable"));
      const emailErr = await findPrivyDidsByEmailDetailed("alice@example.com");
      expect(emailErr.status).toBe("transient_error");

      mockPrivyUsersApi.getByWalletAddress.mockRejectedValueOnce({ status: 404, message: "Not found" });
      const walletMissing = await findPrivyDidByWalletDetailed("So11111111111111111111111111111111111111112");
      expect(walletMissing.status).toBe("not_found");

      // Transient error during resolve-handles must NOT cache negative `{ username: null }`
      mockPrisma.user.findMany.mockResolvedValue([]);
      mockPrivyUsersApi.getByEmailAddress.mockRejectedValueOnce(new Error("ETIMEDOUT"));
      mockPrivyUsersApi.search.mockRejectedValueOnce(new Error("ETIMEDOUT"));

      const req1 = new NextRequest("https://www.commentprotocol.com/api/v1/users/resolve-handles", {
        method: "POST",
        headers: {
          authorization: `Bearer ${"a".repeat(32)}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ emails: ["bob-transient@example.com"] }),
      });
      const res1 = await postResolveHandlesRoute(req1);
      expect(res1.status).toBe(200);
      expect((await res1.json()).byEmail).toEqual({});

      // Retry after Privy recovers -> must query Privy again (not poisoned!) and return handle
      mockPrivyUsersApi.getByEmailAddress.mockResolvedValueOnce({ id: "did:privy:bob" });
      mockPrivyUsersApi.search.mockResolvedValueOnce([]);
      mockPrisma.user.findMany.mockResolvedValueOnce([
        {
          id: "u_bob",
          privyDid: "did:privy:bob",
          username: "bobhandle",
          email: "bob-transient@example.com",
          emailVerifiedAt: new Date(),
        },
      ]);

      const req2 = new NextRequest("https://www.commentprotocol.com/api/v1/users/resolve-handles", {
        method: "POST",
        headers: {
          authorization: `Bearer ${"a".repeat(32)}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ emails: ["bob-transient@example.com"] }),
      });
      const res2 = await postResolveHandlesRoute(req2);
      expect((await res2.json()).byEmail["bob-transient@example.com"]).toBe("bobhandle");
    });

    it("verify-proof does NOT cache transient errors (429/fetch failed) and DOES cache deterministic verdicts", async () => {
      process.env.RISC0_PROVER_URL = "https://prover.example.com";
      process.env.RISC0_EXPECTED_IMAGE_ID = "a".repeat(64);
      const seal = "ab".repeat(40);

      // Stub fetch for prover `/verify` — first returns 429 (transient)
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        new Response("rate limited", { status: 429 }),
      );

      const makeReq = (ip: string, s = seal) =>
        new NextRequest("https://www.commentprotocol.com/api/v1/pools/verify-proof", {
          method: "POST",
          headers: { "content-type": "application/json", "x-forwarded-for": ip },
          body: JSON.stringify({ seal: s }),
        });

      const r1 = await postVerifyProofRoute(makeReq("203.0.113.10"));
      const j1 = (await r1.json()) as { verified: boolean; reason: string; cached?: boolean };
      expect(j1.verified).toBe(false);
      expect(j1.reason).toBe("prover_verify_http_429");

      // Second request with same seal -> transient network error ("fetch failed") also NOT cached
      fetchSpy.mockRejectedValueOnce(new Error("fetch failed"));
      const r1b = await postVerifyProofRoute(makeReq("203.0.113.13"));
      const j1b = (await r1b.json()) as { verified: boolean; reason: string; cached?: boolean };
      expect(j1b.verified).toBe(false);
      expect(j1b.cached).toBeUndefined();

      // Third request with same seal after prover recovers -> must NOT return cached=true!
      fetchSpy.mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            verified: true,
            reason: "risc0_crypto_verified",
            imageId: "a".repeat(64),
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
      const r2 = await postVerifyProofRoute(makeReq("203.0.113.11"));
      const j2 = (await r2.json()) as { verified: boolean; cached?: boolean };
      expect(j2.verified).toBe(true);
      expect(j2.cached).toBeUndefined();

      // Fourth request with same seal -> NOW cached=true!
      const r3 = await postVerifyProofRoute(makeReq("203.0.113.12"));
      const j3 = (await r3.json()) as { verified: boolean; cached?: boolean };
      expect(j3.verified).toBe(true);
      expect(j3.cached).toBe(true);
    });
  });

  // ---------------------------------------------------------------------------
  // H-5: PoP nonce fail-closed in prod + failClosed rate limits
  // ---------------------------------------------------------------------------
  describe("H-5: PoP nonce fail-closed in production & extension auth failClosed rate limits", () => {
    it("POST /api/v1/extension/session returns 503 when REQUIRE_EXT_SESSION_POP=true in prod and Redis errors", async () => {
      (process.env as Record<string, string | undefined>).NODE_ENV = "production";
      process.env.REQUIRE_EXT_SESSION_POP = "true";
      process.env.UPSTASH_REDIS_REST_URL = "https://mock-upstash.upstash.io";
      process.env.UPSTASH_REDIS_REST_TOKEN = "token-123";
      resetRedisClientForTests();

      const kp = Keypair.generate();
      const extPubkey = kp.publicKey.toBase58();
      const timestamp = String(Date.now());
      const nonce = "pop_nonce_failclosed_1234";
      const popMsg = buildExtensionSessionPopMessage({
        extPubkey,
        subject: "u_ext_1",
        timestamp,
        nonce,
      });
      const popSig = signBytes(popMsg, kp);

      mockAuthUser.getAuthedPrivyUser.mockResolvedValue({
        id: "u_ext_1",
        privyDid: "did:privy:ext1",
        username: "extuser",
        walletAddress: null,
        ethWalletAddress: null,
        karma: 10,
        extSessionVersion: 0,
      });
      mockPrisma.user.findUnique.mockResolvedValue(null);
      mockPrisma.protocolComment.findFirst.mockResolvedValue(null);
      mockPrisma.protocolCommentVote.findFirst.mockResolvedValue(null);
      mockPrisma.protocolStakedClaim.findFirst.mockResolvedValue(null);
      mockPrisma.protocolCommunityNote.findFirst.mockResolvedValue(null);

      // Rate limit EVAL succeeds, then PoP Redis SET fails with 500
      vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
        const body = init?.body ? JSON.parse(String(init.body)) : [];
        if (Array.isArray(body) && body[0] === "EVAL") {
          return new Response(JSON.stringify({ result: [1, 19, 0] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response("Redis down", { status: 500 });
      });

      const req = new NextRequest("https://www.commentprotocol.com/api/v1/extension/session", {
        method: "POST",
        headers: {
          authorization: "Bearer privy-token",
          "content-type": "application/json",
          "x-forwarded-for": "198.51.100.1",
        },
        body: JSON.stringify({
          extPubkey,
          popSignature: popSig,
          popTimestamp: timestamp,
          popNonce: nonce,
          popSubject: "u_ext_1",
        }),
      });

      const res = await postExtensionSessionRoute(req);
      expect(res.status).toBe(503);
    });

    it("enforces VERIFY_CACHE_MAX_ENTRIES=256 on Redis-hit writes in verify-proof and enables failClosed rate limits on extension session routes", async () => {
      process.env.RISC0_PROVER_URL = "https://prover.example.com";
      process.env.RISC0_EXPECTED_IMAGE_ID = "a".repeat(64);
      process.env.UPSTASH_REDIS_REST_URL = "https://mock-upstash.upstash.io";
      process.env.UPSTASH_REDIS_REST_TOKEN = "token-123";
      resetRedisClientForTests();

      const redisGets: string[] = [];
      vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
        const body = init?.body ? JSON.parse(String(init.body)) : [];
        if (Array.isArray(body) && body[0] === "EVAL") {
          return new Response(JSON.stringify({ result: [1, 4, 0] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (Array.isArray(body) && body[0] === "GET") {
          redisGets.push(String(body[1]));
          return new Response(
            JSON.stringify({
              result: JSON.stringify({ verified: true, reason: "risc0_crypto_verified" }),
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ result: "OK" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      });

      const makeSeal = (idx: number) => idx.toString(16).padStart(80, "0");
      for (let i = 0; i < 260; i += 1) {
        const req = new NextRequest("https://www.commentprotocol.com/api/v1/pools/verify-proof", {
          method: "POST",
          headers: { "content-type": "application/json", "x-forwarded-for": `198.51.101.${i % 250}` },
          body: JSON.stringify({ seal: makeSeal(i) }),
        });
        const res = await postVerifyProofRoute(req);
        expect(res.status).toBe(200);
      }

      // Seal #0 must have been evicted from L1 (cap = 256), so querying it again hits Redis!
      const getsBefore = redisGets.length;
      const recheck = await postVerifyProofRoute(
        new NextRequest("https://www.commentprotocol.com/api/v1/pools/verify-proof", {
          method: "POST",
          headers: { "content-type": "application/json", "x-forwarded-for": "198.51.102.1" },
          body: JSON.stringify({ seal: makeSeal(0) }),
        }),
      );
      expect(recheck.status).toBe(200);
      expect(redisGets.length).toBe(getsBefore + 1);

      // Verify all 3 extension session routes enforce `{ failClosed: true }`
      const repoRoot = path.resolve(__dirname, "../..");
      for (const rel of [
        "src/app/api/v1/extension/session/route.ts",
        "src/app/api/v1/extension/session/code/route.ts",
        "src/app/api/v1/extension/session/exchange/route.ts",
      ]) {
        const src = fs.readFileSync(path.join(repoRoot, rel), "utf8");
        expect(src).toContain("failClosed: true");
      }
    });
  });

  // ---------------------------------------------------------------------------
  // M-1: Dedicated deleteCommittingAt lock column in committer.ts
  // ---------------------------------------------------------------------------
  describe("M-1: Author-delete batching uses deleteCommittingAt exclusively", () => {
    it("uses deleteCommittingAt on recovery, claim, and update without touching committingAt", async () => {
      const sqlStatements: string[] = [];
      mockPrisma.$queryRaw.mockImplementation(async (query: { strings?: string[] }) => {
        if (query?.strings) sqlStatements.push(query.strings.join("?"));
        return [{ id: "comment_del_1" }];
      });
      mockPrisma.protocolCommentVote.findMany.mockResolvedValue([]);
      mockPrisma.protocolModerationAction.findMany.mockResolvedValue([]);
      mockPrisma.protocolComment.findMany.mockResolvedValue([
        {
          id: "comment_del_1",
          appId: "comment-protocol",
          deleteSignature: "sig_del_1",
          deletePayloadJson: JSON.stringify({
            protocol: "comment-protocol",
            schema: "delete.v1",
            author: Keypair.generate().publicKey.toBase58(),
            comment_id: "comment_del_1",
            comment_cid_hash: "c".repeat(64),
            created_at: "2026-12-28T12:00:00Z",
            nonce: "del_nonce_1",
            client: "web",
            signature: "sig_del_1",
          }),
        },
      ]);
      mockPrisma.protocolComment.updateMany.mockResolvedValue({ count: 1 });

      await processPendingActionBatches(50);

      // Recovery call on protocolComment uses deleteCommittingAt, NOT committingAt
      const commentUpdateCalls = mockPrisma.protocolComment.updateMany.mock.calls;
      expect(commentUpdateCalls.length).toBeGreaterThanOrEqual(2);
      for (const [arg] of commentUpdateCalls) {
        expect(arg.data).toHaveProperty("deleteCommittingAt", null);
        expect(arg.data).not.toHaveProperty("committingAt");
      }
      // Claim SQL sets deleteCommittingAt = NOW()
      expect(sqlStatements.some((s) => s.includes('"deleteCommittingAt" = NOW()'))).toBe(true);
      expect(sqlStatements.some((s) => s.includes('"committingAt" = NOW()'))).toBe(false);
    });
  });

  // ---------------------------------------------------------------------------
  // M-2: Intelligence key disambiguation & cooldown release, chunked MGET/pipeline, invalid Redis env
  // ---------------------------------------------------------------------------
  describe("M-2: Cache collisions, cooldown release, chunked Redis batching & invalid Redis env", () => {
    it("hashes appId & disambiguates prefixes in intelligence.ts and shortens cooldown on transient OpenAI error", async () => {
      const k1 = buildIntelligenceCacheKeys("latest", "h1", "c1");
      const k2 = buildIntelligenceCacheKeys("a:b", "h1", "c1");
      expect(k1.cacheKey).not.toBe(k1.latestKey);
      expect(k1.cacheKey).toContain("intelligence:llm:item:");
      expect(k1.latestKey).toContain("intelligence:llm:latest:");
      expect(k1.cacheKey).not.toContain(":latest:");
      expect(k2.cacheKey).not.toContain("a:b");

      // Transient OpenAI error (`null`) shortens Redis cooldown to 30s instead of leaving 1800s stuck
      process.env.OPENAI_API_KEY = "sk-test";
      process.env.UPSTASH_REDIS_REST_URL = "https://mock-upstash.upstash.io";
      process.env.UPSTASH_REDIS_REST_TOKEN = "token-123";
      resetRedisClientForTests();

      const redisCommands: Array<string[]> = [];
      vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
        const cmd = JSON.parse(String(init?.body)) as string[];
        redisCommands.push(cmd);
        const result = cmd[0] === "SET" ? "OK" : null;
        return new Response(JSON.stringify({ result }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      });
      mockLlm.tryLlmTargetSummary.mockResolvedValueOnce(null);
      mockPrisma.protocolComment.findMany.mockResolvedValue(
        Array.from({ length: 5 }, (_, idx) => ({
          id: `c_${idx}`,
          body: `Comment body ${idx}`,
          upvotes: 2,
          downvotes: 0,
          score: 2,
          createdAt: new Date(Date.now() + idx * 1000),
          userId: `u_${idx}`,
          user: { humanityTier: 2, protocolReputationScore: 10 },
          authorWallet: `w_${idx}`,
        })),
      );

      await getTargetIntelligence("comment-protocol", "f".repeat(64));

      const cooldownWrites = redisCommands.filter(
        (cmd) => cmd[0] === "SET" && cmd[1].startsWith("intel:cd:"),
      );
      expect(cooldownWrites).toHaveLength(2);
      // First acquires 1800s NX, second shortens to 30s after transient OpenAI failure!
      expect(cooldownWrites[0]).toContain("1800");
      expect(cooldownWrites[1]).toContain("30");
    });

    it("chunks Redis mget and pipeline writes to <= 100 keys in streak.ts and badges.ts", async () => {
      process.env.UPSTASH_REDIS_REST_URL = "https://mock-upstash.upstash.io";
      process.env.UPSTASH_REDIS_REST_TOKEN = "token-123";
      resetRedisClientForTests();

      const mgetSizes: number[] = [];
      const pipelineSizes: number[] = [];

      vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const url = String(input);
        const body = JSON.parse(String(init?.body)) as unknown[];
        if (url.endsWith("/pipeline")) {
          pipelineSizes.push(body.length);
          return new Response(JSON.stringify(body.map(() => ({ result: "OK" }))), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        const cmd = body as string[];
        if (cmd[0] === "MGET") {
          const keyCount = cmd.length - 1;
          mgetSizes.push(keyCount);
          return new Response(
            JSON.stringify({ result: Array.from({ length: keyCount }, () => null) }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ result: null }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      });

      const users250 = Array.from({ length: 250 }, (_, i) => ({
        id: `u_chunk_${i}`,
        privyDid: `did:privy:chunk_${i}`,
        username: `user_${i}`,
        about: null,
        email: null,
        karma: 0,
        walletAddress: null,
        ethWalletAddress: null,
        reputationMicroUsdc: BigInt(0),
        tipJarMicroUsdc: BigInt(0),
        onChainProfilePda: null,
        worldIdNullifier: null,
        humanityVerified: false,
        humanityExpiresAt: null,
        gitcoinVerified: false,
        gitcoinExpiresAt: null,
        og69Verified: false,
      }));

      mockPrisma.$queryRaw.mockResolvedValue([]);
      await computeUserStreaksBatch(users250);
      expect(mgetSizes).toEqual([100, 100, 50]);
      expect(pipelineSizes).toEqual([100, 100, 50]);

      mgetSizes.length = 0;
      pipelineSizes.length = 0;
      clearStreakCache();
      mockPrisma.user.findMany.mockResolvedValue(users250);
      await computeAuthorBadgeSummariesBatch(
        users250.map((u) => ({ userId: u.id })),
        { includePrivy: false },
      );
      expect(mgetSizes.every((n) => n <= 100)).toBe(true);
      expect(pipelineSizes.every((n) => n <= 100)).toBe(true);
      expect(mgetSizes.slice(0, 3)).toEqual([100, 100, 50]);
    });

    it("fails closed in production when UPSTASH_REDIS_REST_URL is set but invalid", async () => {
      (process.env as Record<string, string | undefined>).NODE_ENV = "production";
      process.env.UPSTASH_REDIS_REST_URL = "http://insecure-not-https.upstash.io";
      process.env.UPSTASH_REDIS_REST_TOKEN = "token-123";
      resetRedisClientForTests();

      expect(getRedis()).toBeNull();
      expect(isRedisEnvConfiguredButInvalid()).toBe(true);

      const rl = await checkRateLimit("test:invalid-redis-env", 10, 60, {
        failClosed: true,
      });
      expect(rl.allowed).toBe(false);
    });
  });

  // ---------------------------------------------------------------------------
  // L-1 & M-3/M-4/M-5: Hygiene, migration SQL, .env.example, CI workflow
  // ---------------------------------------------------------------------------
  describe("L-1 & M-3/M-4/M-5: Bounded trackers, migration SQL, env docs & CI Postgres check", () => {
    it("bounds inMemoryRetryTrackers in force-include.ts to <= 2000 entries", () => {
      let lastSize = 0;
      for (let i = 0; i < 2_250; i += 1) {
        lastSize = _recordForceIncludeRetryForTests(`sig_${i}`);
      }
      expect(lastSize).toBeLessThanOrEqual(2_000);
    });

    it("validates migration SQL, schema.prisma hygiene comments, .env.example, and ci.yml Postgres migrate deploy", () => {
      const repoRoot = path.resolve(__dirname, "../..");
      const migrationSql = fs.readFileSync(
        path.join(repoRoot, "prisma/migrations/20261229120000_audit_v5_fixes/migration.sql"),
        "utf8",
      );
      expect(migrationSql).toContain('ADD COLUMN IF NOT EXISTS "canonicalExtrasJson" TEXT');
      expect(migrationSql).toContain('ADD COLUMN IF NOT EXISTS "deleteCommittingAt" TIMESTAMP(3)');
      expect(migrationSql).toContain('DROP INDEX IF EXISTS "User_ethWalletAddress_lower_idx"');
      expect(migrationSql).toContain("User_ethWalletAddress_lowercase_check");

      const schemaPrisma = fs.readFileSync(path.join(repoRoot, "prisma/schema.prisma"), "utf8");
      expect(schemaPrisma).toContain("canonicalExtrasJson");
      expect(schemaPrisma).toContain("deleteCommittingAt");
      expect(schemaPrisma).toContain("PrizePool_positive_balance_idx");
      expect(schemaPrisma).toContain("CREATE INDEX CONCURRENTLY");

      const envExample = fs.readFileSync(path.join(repoRoot, ".env.example"), "utf8");
      expect(envExample).toMatch(/^DIRECT_URL=/m);
      expect(envExample).toContain("UPSTASH_REDIS_REST_URL");
      expect(envExample).toContain("UPSTASH_REDIS_REST_TOKEN");
      expect(envExample).toContain("RATE_LIMIT_REQUIRE_DISTRIBUTED");

      const ciYml = fs.readFileSync(path.join(repoRoot, ".github/workflows/ci.yml"), "utf8");
      expect(ciYml).toContain("postgres:16-alpine");
      expect(ciYml).toContain("npx prisma migrate deploy");
    });
  });
});
