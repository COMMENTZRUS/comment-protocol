import fs from "node:fs";
import path from "node:path";
import nacl from "tweetnacl";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Keypair } from "@solana/web3.js";
import {
  attachSignature,
  buildSignatureMessage,
  buildUnsignedComment,
  computeCommentLeafHash,
  encodeBase58,
  verifyMerkleProofLocally,
} from "@commentzrus/protocol-sdk";
import { buildSignedAns104DataItem, isValidArweaveTxId } from "@/lib/protocol/arweave";
import {
  buildMerkleTree,
  leafHashForComment,
  merkleProofForLeaf,
  verifyMerkleProof,
} from "@/lib/protocol/merkle";
import {
  FTDP_CONSENT_BIT_KARMA_REPUTATION,
  buildFtdpAuthHeaders,
  buildStrictFtdpSignalPayload,
  clearFtdpCaches,
  emitFtdpCommentEvent,
  fetchFtdpZkReceipt,
  getFtdpBaseUrl,
  hasKarmaReputationConsent,
} from "@/lib/ftdp/client";

const mocks = vi.hoisted(() => ({
  getAuthedDbUser: vi.fn(),
  getAuthedDbUserWithMeta: vi.fn(),
  checkRateLimit: vi.fn(),
  ingestSignedComment: vi.fn(),
  findDomainAndPoolByApex: vi.fn(),
  fetchScopedComments: vi.fn(),
  ensurePrizePool: vi.fn(),
  emitFtdpCommentEvent: vi.fn(),
  prisma: {
    domain: { findFirst: vi.fn(), create: vi.fn(), findUnique: vi.fn() },
    rewardPool: { upsert: vi.fn() },
    prizePool: { findUnique: vi.fn(), findMany: vi.fn() },
    prizePoolEarning: { groupBy: vi.fn(), findMany: vi.fn() },
    user: { findUnique: vi.fn() },
    userWalletLedger: { findMany: vi.fn() },
    userWithdrawalRequest: { findMany: vi.fn() },
  },
}));

vi.mock("@/lib/prisma", () => ({ prisma: mocks.prisma }));
vi.mock("@/lib/auth-user", () => ({
  getAuthedDbUser: mocks.getAuthedDbUser,
  getAuthedDbUserWithMeta: mocks.getAuthedDbUserWithMeta,
}));
vi.mock("@/lib/rate-limit", () => ({
  checkRateLimit: mocks.checkRateLimit,
  getClientIp: () => "203.0.113.10",
  rateLimitResponse: () => new Response(JSON.stringify({ error: "Rate limited" }), { status: 429 }),
}));
vi.mock("@/lib/prize-pools/service", () => ({
  ensurePrizePool: mocks.ensurePrizePool,
}));
vi.mock("@/lib/api-helpers", () => ({
  findDomainAndPoolByApex: mocks.findDomainAndPoolByApex,
  fetchScopedComments: mocks.fetchScopedComments,
}));
vi.mock("@/lib/protocol/service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/protocol/service")>();
  return {
    ...actual,
    ingestSignedComment: mocks.ingestSignedComment,
  };
});

import { POST as postComments } from "@/app/api/v1/comments/route";
import { GET as getDomainSummary } from "@/app/api/v1/domain/[hostname]/summary/route";
import { GET as getWalletsMe } from "@/app/api/wallets/me/route";
import { GET as getPools } from "@/app/api/pools/route";

describe("Comment Protocol Wave 2 API & Crypto Smoke Suite", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearFtdpCaches();
    mocks.checkRateLimit.mockResolvedValue({ allowed: true, retryAfterSeconds: 0 });
    mocks.getAuthedDbUserWithMeta.mockResolvedValue(null);
    mocks.getAuthedDbUser.mockResolvedValue(null);
    mocks.prisma.domain.findFirst.mockResolvedValue(null);
    mocks.prisma.domain.create.mockResolvedValue({ id: "dom-1", hostname: "example.com" });
    mocks.ensurePrizePool.mockResolvedValue(null);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.FTDP_API_BASE_URL;
    delete process.env.FTDP_AGENT_KEY;
    delete process.env.FTDP_DEFAULT_CONSENT_FLAGS;
  });

  it("POST /api/v1/comments rejects invalid payloads (400) and ingests valid signed comments + emits consented FTDP event (201)", async () => {
    const badReq = new NextRequest("https://www.commentprotocol.com/api/v1/comments", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ appId: "", comment: {} }),
    });
    const badRes = await postComments(badReq);
    expect(badRes.status).toBe(400);

    const kp = nacl.sign.keyPair();
    const author = encodeBase58(kp.publicKey);
    const unsigned = buildUnsignedComment({
      author,
      target: { type: "url", id: "https://example.com/news/post-1" },
      body: "Smoke test signed comment",
      client: "vitest-smoke",
    });
    const msg = buildSignatureMessage(unsigned);
    const sig = encodeBase58(
      nacl.sign.detached(new TextEncoder().encode(msg), kp.secretKey),
    );
    const signed = attachSignature(unsigned, sig);

    mocks.ingestSignedComment.mockResolvedValue({
      id: "a".repeat(64),
      cid: "bafkreismoketestcid",
      targetHash: signed.target_hash,
    });

    const req = new NextRequest("https://www.commentprotocol.com/api/v1/comments", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-ftdp-consent-flags": String(FTDP_CONSENT_BIT_KARMA_REPUTATION),
      },
      body: JSON.stringify({ appId: "topnews", comment: signed }),
    });
    const res = await postComments(req);
    expect(res.status).toBe(201);
    const data = await res.json();
    expect(data).toMatchObject({
      id: "a".repeat(64),
      cid: "bafkreismoketestcid",
      targetHash: signed.target_hash,
      commitmentStatus: "pending",
    });
    expect(mocks.ingestSignedComment).toHaveBeenCalledTimes(1);
  });

  it("GET /api/v1/domain/[hostname]/summary returns 400 on invalid host and 200 with pool summary on valid host", async () => {
    const invalidRes = await getDomainSummary(
      new NextRequest("https://www.commentprotocol.com/api/v1/domain/bad host/summary"),
      { params: Promise.resolve({ hostname: "bad host" }) },
    );
    expect(invalidRes.status).toBe(400);

    mocks.findDomainAndPoolByApex.mockResolvedValue({
      domain: { id: "dom-1", hostname: "theblock.co", pool: { commentCount: 12 } },
      prizePool: {
        id: "pool-1",
        topicKey: "theblock.co",
        solanaBalanceMicroUsdc: BigInt(100_000_000),
        ethBalanceMicroUsdc: BigInt(0),
        dailyDistributionBps: 100,
        topN: 30,
        solanaSplitterPda: "11111111111111111111111111111111",
      },
    });
    mocks.fetchScopedComments.mockResolvedValue({ tree: [] });

    const okRes = await getDomainSummary(
      new NextRequest("https://www.commentprotocol.com/api/v1/domain/theblock.co/summary"),
      { params: Promise.resolve({ hostname: "theblock.co" }) },
    );
    expect(okRes.status).toBe(200);
    const json = await okRes.json();
    expect(json.hostname).toBe("theblock.co");
    expect(json.domainCommentCount).toBe(12);
    expect(json.pool.dailyPayoutMicroUsdc).toBe("1000000");
  });

  it("GET /api/wallets/me enforces 401 auth and serializes 3 USDC buckets + prize pool breakdown", async () => {
    const unauthRes = await getWalletsMe(
      new NextRequest("https://www.commentprotocol.com/api/wallets/me"),
    );
    expect(unauthRes.status).toBe(401);

    mocks.getAuthedDbUser.mockResolvedValue({ id: "user-1" });
    mocks.prisma.user.findUnique.mockResolvedValue({
      id: "user-1",
      username: "alice",
      walletAddress: "6T9t151KH4VKSVhPkmDmPp8vbqBe7Wyd8YEXnNkFZXGA",
      ethWalletAddress: null,
      preferredPayoutChain: "solana",
      commentEarningsMicroUsdc: BigInt(5_000_000),
      reputationMicroUsdc: BigInt(2_500_000),
      tipJarMicroUsdc: BigInt(1_000_000),
      tipDestination: "comment_earnings",
    });
    mocks.prisma.prizePoolEarning.groupBy.mockResolvedValue([]);
    mocks.prisma.userWalletLedger.findMany.mockResolvedValue([]);
    mocks.prisma.userWithdrawalRequest.findMany.mockResolvedValue([]);

    const okRes = await getWalletsMe(
      new NextRequest("https://www.commentprotocol.com/api/wallets/me", {
        headers: { authorization: "Bearer valid_token" },
      }),
    );
    expect(okRes.status).toBe(200);
    const json = await okRes.json();
    expect(json.username).toBe("alice");
    expect(json.commentEarningsMicroUsdc).toBe("5000000");
    expect(json.reputationMicroUsdc).toBe("2500000");
    expect(json.tipJarMicroUsdc).toBe("1000000");
  });

  it("GET /api/pools validates topicType filter and preserves live mainnet Solana splitter Program ID", async () => {
    const badRes = await getPools(
      new NextRequest("https://www.commentprotocol.com/api/pools?topicType=invalid"),
    );
    expect(badRes.status).toBe(400);

    mocks.prisma.prizePool.findMany.mockResolvedValue([
      {
        id: "pool-1",
        topicType: "domain",
        topicKey: "theblock.co",
        label: "theblock.co",
        dailyDistributionBps: 100,
        topN: 30,
        solanaBalanceMicroUsdc: BigInt(500_000_000),
        ethBalanceMicroUsdc: BigInt(0),
        totalDonatedMicroUsdc: BigInt(500_000_000),
        totalDistributedMicroUsdc: BigInt(10_000_000),
        lastDistributedAt: null,
        solanaSplitterPda: null,
        updatedAt: new Date("2026-12-22T00:00:00Z"),
        _count: { donations: 2, distributions: 1 },
      },
    ]);

    process.env.NEXT_PUBLIC_SOLANA_PRIZE_SPLITTER_PROGRAM_ID =
      "DtrDjzhjvxR3kRj5b9ss8xZ5YGSJxvzUBuQ7ffQBRJhB";
    const okRes = await getPools(
      new NextRequest("https://www.commentprotocol.com/api/pools?topicType=domain"),
    );
    delete process.env.NEXT_PUBLIC_SOLANA_PRIZE_SPLITTER_PROGRAM_ID;
    expect(okRes.status).toBe(200);
    const json = await okRes.json();
    expect(json.summary.poolCount).toBe(1);
    expect(json.summary.totalTvlMicroUsdc).toBe("500000000");
    expect(json.rails.solanaSplitterProgramId).toBe(
      "DtrDjzhjvxR3kRj5b9ss8xZ5YGSJxvzUBuQ7ffQBRJhB",
    );
    const solanaLibRs = fs.readFileSync(
      path.resolve(
        process.cwd(),
        "contracts/multisplitter/solana/programs/usdc-prize-splitter/src/lib.rs",
      ),
      "utf8",
    );
    expect(solanaLibRs).toContain(
      'declare_id!("DtrDjzhjvxR3kRj5b9ss8xZ5YGSJxvzUBuQ7ffQBRJhB")',
    );
  });

  it("FTDP HTTP client enforces Consent Bit 4, zero-PII payload, SSRF blocking, and fail-open offline fallback", async () => {
    expect(hasKarmaReputationConsent(0)).toBe(false);
    expect(hasKarmaReputationConsent(15)).toBe(false);
    expect(hasKarmaReputationConsent(16)).toBe(true);
    expect(hasKarmaReputationConsent(BigInt(17))).toBe(true);

    expect(() => getFtdpBaseUrl("https://169.254.169.254")).toThrow(/blocked_ftdp_base_url/);
    expect(() =>
      buildStrictFtdpSignalPayload({
        publisherId: "alice@example.com",
        category: "comment_posted",
        engagementBucket: "comment_v1",
        consentFlags: BigInt(16),
      }),
    ).toThrow(/pii_forbidden/);

    const authHeaders = buildFtdpAuthHeaders({ agentKey: "ftdp_agt_test_123" });
    expect(authHeaders["x-ftdp-agent-key"]).toBe("ftdp_agt_test_123");
    expect(authHeaders["x-ftdp-actor-id"]).toBeUndefined();

    // Unconsented event MUST be skipped
    const skipped = await emitFtdpCommentEvent({
      appId: "topnews",
      targetHash: "a".repeat(64),
      authorWallet: "6T9t151KH4VKSVhPkmDmPp8vbqBe7Wyd8YEXnNkFZXGA",
      consentFlags: BigInt(0),
      baseUrl: "https://ftdp-node-production.up.railway.app",
      fetchImpl: async () => new Response("{}", { status: 202 }),
    });
    expect(skipped).toEqual({ forwarded: false, reason: "consent_bit4_not_granted" });

    // Consented event posts strict zero-PII payload with x-ftdp-agent-key
    let sentBody: Record<string, unknown> | null = null;
    let sentAuth: string | null = null;
    const okForward = await emitFtdpCommentEvent({
      appId: "topnews",
      targetHash: "a".repeat(64),
      authorWallet: "6T9t151KH4VKSVhPkmDmPp8vbqBe7Wyd8YEXnNkFZXGA",
      consentFlags: BigInt(16),
      baseUrl: "https://ftdp-node-production.up.railway.app",
      agentKey: "ftdp_agt_smoke",
      fetchImpl: async (_url, init) => {
        const headers = init?.headers as Record<string, string>;
        sentAuth = headers["x-ftdp-agent-key"] ?? null;
        sentBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response(JSON.stringify({ accepted: true }), { status: 202 });
      },
    });
    expect(okForward).toEqual({ forwarded: true, status: 202 });
    expect(sentAuth).toBe("ftdp_agt_smoke");
    expect(sentBody).toMatchObject({
      unionId: "comment-protocol-union",
      publisherId: "topnews",
      category: "comment_posted",
      engagementBucket: "comment_v1",
      consentGranted: true,
      piiFields: 0,
      consentFlags: "16",
    });

    // Offline ftdp-node MUST fail open without throwing
    const offline = await emitFtdpCommentEvent({
      appId: "topnews",
      targetHash: "a".repeat(64),
      authorWallet: "6T9t151KH4VKSVhPkmDmPp8vbqBe7Wyd8YEXnNkFZXGA",
      consentFlags: BigInt(16),
      baseUrl: "https://ftdp-node-production.up.railway.app",
      fetchImpl: async () => {
        throw new Error("ECONNREFUSED");
      },
    });
    expect(offline.forwarded).toBe(false);
    expect(offline.error).toBe("ftdp_forward_error");

    // Compliance reader sanitizes Arweave / Solscan URLs
    const receipt = await fetchFtdpZkReceipt("comment-protocol-union", {
      baseUrl: "https://ftdp-node-production.up.railway.app",
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            unionId: "comment-protocol-union",
            piiFields: 0,
            arweaveUrl: "https://arweave.net/" + "a".repeat(43),
            solanaExplorerUrl: "javascript:alert(1)",
          }),
          { status: 200 },
        ),
    });
    expect(receipt.ok).toBe(true);
    expect(receipt.arweaveUrl).toBe("https://arweave.net/" + "a".repeat(43));
    expect(receipt.solanaExplorerUrl).toBeNull();
  });

  it("@ftdp/da-anchor ANS-104 & RFC-6962 Merkle proofs match @commentzrus/protocol-sdk and vercel.json preserves both crons", async () => {
    const kp = Keypair.generate();
    const { binary, id } = buildSignedAns104DataItem({
      data: Buffer.from(JSON.stringify({ ok: true }), "utf8"),
      tags: [{ name: "App-Name", value: "Comment-Protocol" }],
      signer: kp,
    });
    expect(binary.byteLength).toBeGreaterThan(100);
    expect(isValidArweaveTxId(id)).toBe(true);

    const meta = {
      id: "b".repeat(64),
      appId: "topnews",
      targetHash: "c".repeat(64),
      cidHash: "d".repeat(64),
      author: kp.publicKey.toBase58(),
    };
    const leafBuf = leafHashForComment(meta);
    const sdkLeafHex = await computeCommentLeafHash(meta);
    expect(leafBuf.toString("hex")).toBe(sdkLeafHex);

    const otherLeaf = leafHashForComment({ ...meta, id: "e".repeat(64) });
    const { root, layers } = buildMerkleTree([leafBuf, otherLeaf]);
    const proof = merkleProofForLeaf(layers, 0);
    expect(verifyMerkleProof(sdkLeafHex, 0, proof, root.toString("hex"))).toBe(true);
    expect(
      await verifyMerkleProofLocally(sdkLeafHex, 0, proof, root.toString("hex")),
    ).toBe(true);

    // Verify both live Vercel Crons remain intact in vercel.json
    const vercelConfig = JSON.parse(
      fs.readFileSync(path.resolve(process.cwd(), "vercel.json"), "utf8"),
    ) as { crons: Array<{ path: string; schedule: string }> };
    expect(vercelConfig.crons.map((c) => c.path)).toEqual([
      "/api/cron/committer",
      "/api/cron/distribute-pools",
    ]);
  });
});
