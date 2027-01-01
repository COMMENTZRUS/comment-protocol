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
  normalizeUrlTarget as sdkNormalizeUrlTarget,
  verifyMerkleProofLocally,
} from "@commentzrus/protocol-sdk";
import { normalizeUrlTarget as backendNormalizeUrlTarget } from "@/lib/protocol/target";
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
  hashPseudonymousContributor,
  parseFtdpConsentFlags,
} from "@/lib/ftdp/client";

const mocks = vi.hoisted(() => ({
  afterCallbacks: [] as Array<() => unknown>,
  getAuthedDbUser: vi.fn(),
  getAuthedDbUserWithMeta: vi.fn(),
  checkRateLimit: vi.fn(),
  ingestSignedComment: vi.fn(),
  voteProtocolComment: vi.fn(),
  findDomainAndPoolByApex: vi.fn(),
  fetchScopedComments: vi.fn(),
  ensurePrizePool: vi.fn(),
  emitFtdpCommentEvent: vi.fn(),
  emitFtdpVoteEvent: vi.fn(),
  prisma: {
    domain: { findFirst: vi.fn(), create: vi.fn(), findUnique: vi.fn() },
    rewardPool: { upsert: vi.fn() },
    prizePool: { findUnique: vi.fn(), findMany: vi.fn() },
    prizePoolEarning: { groupBy: vi.fn(), findMany: vi.fn() },
    protocolComment: { findUnique: vi.fn() },
    user: { findUnique: vi.fn() },
    userWalletLedger: { findMany: vi.fn() },
    userWithdrawalRequest: { findMany: vi.fn() },
  },
}));

vi.mock("next/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("next/server")>();
  return {
    ...actual,
    after: (cb: () => unknown) => {
      mocks.afterCallbacks.push(cb);
    },
  };
});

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
vi.mock("@/lib/api-helpers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api-helpers")>();
  return {
    ...actual,
    findDomainAndPoolByApex: mocks.findDomainAndPoolByApex,
    fetchScopedComments: mocks.fetchScopedComments,
  };
});
vi.mock("@/lib/protocol/service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/protocol/service")>();
  return {
    ...actual,
    ingestSignedComment: mocks.ingestSignedComment,
    voteProtocolComment: mocks.voteProtocolComment,
  };
});
vi.mock("@/lib/ftdp/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/ftdp/client")>();
  return {
    ...actual,
    emitFtdpCommentEvent: (...args: Parameters<typeof actual.emitFtdpCommentEvent>) => {
      mocks.emitFtdpCommentEvent(...args);
      return actual.emitFtdpCommentEvent(...args);
    },
    emitFtdpVoteEvent: (...args: Parameters<typeof actual.emitFtdpVoteEvent>) => {
      mocks.emitFtdpVoteEvent(...args);
      return actual.emitFtdpVoteEvent(...args);
    },
  };
});

import { OPTIONS as optionsComments, POST as postComments } from "@/app/api/v1/comments/route";
import { POST as postVote } from "@/app/api/v1/comment/[commentId]/vote/route";
import { parseCanonicalComment, safeThreadUrl } from "@/lib/protocol/service";
import { GET as getDomainSummary } from "@/app/api/v1/domain/[hostname]/summary/route";
import { GET as getWalletsMe } from "@/app/api/wallets/me/route";
import { GET as getPools } from "@/app/api/pools/route";

describe("Comment Protocol Wave 2 API & Crypto Smoke Suite", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.afterCallbacks.length = 0;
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

    // M-V4-31: Unauthenticated requests MUST NOT honor unsigned x-ftdp-consent-flags headers
    const unauthReq = new NextRequest("https://www.commentprotocol.com/api/v1/comments", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-ftdp-consent-flags": String(FTDP_CONSENT_BIT_KARMA_REPUTATION),
      },
      body: JSON.stringify({ appId: "topnews", comment: signed }),
    });
    const unauthRes = await postComments(unauthReq);
    expect(unauthRes.status).toBe(201);
    expect(mocks.afterCallbacks.length).toBe(0);
    expect(mocks.emitFtdpCommentEvent).not.toHaveBeenCalled();

    // Authenticated request emits consented FTDP event via Promise-returning after() callback
    mocks.getAuthedDbUserWithMeta.mockResolvedValueOnce({
      user: { id: "u-smoke", walletAddress: author },
      verifiedExtPubkey: null,
    });
    const req = new NextRequest("https://www.commentprotocol.com/api/v1/comments", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer valid_token",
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
    expect(mocks.ingestSignedComment).toHaveBeenCalledTimes(2);
    // H-1: Next.js after() callback MUST return a Promise so Vercel waitUntil stays open
    expect(mocks.afterCallbacks.length).toBe(1);
    const afterRet = mocks.afterCallbacks[0]();
    expect(afterRet).toBeInstanceOf(Promise);
    await afterRet;
    expect(mocks.emitFtdpCommentEvent).toHaveBeenCalledTimes(1);
    expect(mocks.emitFtdpCommentEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        appId: "topnews",
        targetHash: signed.target_hash,
        authorWallet: signed.author,
        consentFlags: String(FTDP_CONSENT_BIT_KARMA_REPUTATION),
      }),
    );

    // M-7: OPTIONS preflight allows x-ftdp-consent-flags
    const optRes = await optionsComments(
      new NextRequest("https://www.commentprotocol.com/api/v1/comments", {
        method: "OPTIONS",
        headers: { origin: "https://topnews.network" },
      }),
    );
    expect(optRes.status).toBe(204);
    expect(optRes.headers.get("access-control-allow-headers")).toContain("x-ftdp-consent-flags");

    // M-8: Oversized request body rejected with 413 via streaming limit
    const bigRes = await postComments(
      new NextRequest("https://www.commentprotocol.com/api/v1/comments", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "x".repeat(70 * 1024),
      }),
    );
    expect(bigRes.status).toBe(413);

    // M-9: javascript: URL target rejected by parseCanonicalComment & sanitized in safeThreadUrl
    expect(
      parseCanonicalComment({
        ...signed,
        target: { type: "url", id: "javascript:alert(1)" },
      }),
    ).toBeNull();
    expect(safeThreadUrl("javascript:alert(1)")).toBe("");
    expect(safeThreadUrl("//evil.com/phish")).toBe("");
    expect(safeThreadUrl("https://topnews.network/crypto/item/123")).toBe("/crypto/item/123");
    expect(safeThreadUrl("/crypto/item/123")).toBe("/crypto/item/123");
  });

  it("POST /api/v1/comment/[commentId]/vote enforces streaming 413, returns Promise in after(), and skips FTDP on no-op repeat vote", async () => {
    mocks.getAuthedDbUserWithMeta.mockResolvedValue({
      user: { id: "u1", walletAddress: "6T9t151KH4VKSVhPkmDmPp8vbqBe7Wyd8YEXnNkFZXGA" },
      verifiedExtPubkey: null,
    });
    mocks.prisma.protocolComment.findUnique.mockResolvedValue({
      score: 5,
      appId: "topnews",
      targetHash: "a".repeat(64),
    });

    // Streaming 413 on > 16 KiB vote payload
    const bigVote = await postVote(
      new NextRequest("https://www.commentprotocol.com/api/v1/comment/cmt1/vote", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer tok",
        },
        body: "x".repeat(20 * 1024),
      }),
      { params: Promise.resolve({ commentId: "cmt1" }) },
    );
    expect(bigVote.status).toBe(413);

    // Changed vote schedules FTDP via Promise-returning after() callback
    mocks.voteProtocolComment.mockResolvedValueOnce({ signed: true, changed: true });
    const okVote = await postVote(
      new NextRequest("https://www.commentprotocol.com/api/v1/comment/cmt1/vote", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer tok",
          "x-ftdp-consent-flags": "16",
        },
        body: JSON.stringify({ voteType: "up" }),
      }),
      { params: Promise.resolve({ commentId: "cmt1" }) },
    );
    expect(okVote.status).toBe(200);
    expect(mocks.afterCallbacks.length).toBe(1);
    const voteAfterRet = mocks.afterCallbacks[0]();
    expect(voteAfterRet).toBeInstanceOf(Promise);
    await voteAfterRet;
    expect(mocks.emitFtdpVoteEvent).toHaveBeenCalledTimes(1);

    // Idempotent no-op repeat vote (changed: false) does NOT emit duplicate FTDP vote event
    mocks.afterCallbacks.length = 0;
    mocks.voteProtocolComment.mockResolvedValueOnce({ signed: true, changed: false });
    const noopVote = await postVote(
      new NextRequest("https://www.commentprotocol.com/api/v1/comment/cmt1/vote", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer tok",
          "x-ftdp-consent-flags": "16",
        },
        body: JSON.stringify({ voteType: "up" }),
      }),
      { params: Promise.resolve({ commentId: "cmt1" }) },
    );
    expect(noopVote.status).toBe(200);
    expect(mocks.afterCallbacks.length).toBe(0);
    expect(mocks.emitFtdpVoteEvent).toHaveBeenCalledTimes(1);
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
      agentKey: "ftdp_agt_smoke",
      fetchImpl: async () => {
        throw new Error("ECONNREFUSED");
      },
    });
    expect(offline.forwarded).toBe(false);
    expect(offline.error).toBe("ftdp_forward_error");

    // Missing auth key MUST skip outbound POST cleanly
    const noAuth = await emitFtdpCommentEvent({
      appId: "topnews",
      targetHash: "a".repeat(64),
      authorWallet: "6T9t151KH4VKSVhPkmDmPp8vbqBe7Wyd8YEXnNkFZXGA",
      consentFlags: BigInt(16),
      baseUrl: "https://ftdp-node-production.up.railway.app",
      fetchImpl: async () => new Response("{}", { status: 202 }),
    });
    expect(noAuth).toEqual({ forwarded: false, reason: "missing_auth_key" });

    // H-5: Unbounded BigInt DoS rejected (> 64-bit returns 0n)
    expect(parseFtdpConsentFlags(`0x${"f".repeat(17)}`)).toBe(BigInt(0));
    expect(parseFtdpConsentFlags(`0x${"f".repeat(20_000)}`)).toBe(BigInt(0));
    expect(parseFtdpConsentFlags("18446744073709551616")).toBe(BigInt(0));
    expect(parseFtdpConsentFlags("0xffffffffffffffff")).toBe(
      (BigInt(1) << BigInt(64)) - BigInt(1),
    );

    // H-2: Trailing-dot SSRF blocked & public fc/fd domains allowed
    expect(() => getFtdpBaseUrl("https://localhost.")).toThrow(/blocked_ftdp_base_url/);
    expect(() => getFtdpBaseUrl("https://metadata.google.internal.")).toThrow(
      /blocked_ftdp_base_url/,
    );
    expect(getFtdpBaseUrl("https://fdroid.org")).toBe("https://fdroid.org");

    // Low #7 / M-V4-31: Dedicated >=32-char FTDP_UID_HMAC_SECRET required (never falls back to FTDP_AGENT_KEY)
    process.env.FTDP_AGENT_KEY = "ftdp_agt_only";
    expect(hashPseudonymousContributor("wallet1")).toBeUndefined();
    delete process.env.FTDP_AGENT_KEY;
    expect(hashPseudonymousContributor("wallet1", "short_secret_under_32_chars")).toBeUndefined();
    const h1 = hashPseudonymousContributor("wallet1", "secret_a_012345678901234567890123");
    const h2 = hashPseudonymousContributor("wallet1", "secret_b_012345678901234567890123");
    expect(h1).toMatch(/^[a-f0-9]{64}$/);
    expect(h1).not.toBe(h2);

    // C-1: SDK v2.0.1 normalizeUrlTarget matches backend target.ts 100%
    for (const u of [
      "https://Example.COM/path/?a=2&B=1&a=1",
      "https://youtube.com/watch?v=1&ab_channel=test&List=PL123",
      "https://example.com/doc/?id=42&token=secret&x-amz-signature=abc&foo_bar=1&foo-bar=2",
    ]) {
      expect(sdkNormalizeUrlTarget(u)).toBe(backendNormalizeUrlTarget(u));
    }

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

    // Verify all live Vercel Crons remain intact in vercel.json (including 3:25 AM backup)
    const vercelConfig = JSON.parse(
      fs.readFileSync(path.resolve(process.cwd(), "vercel.json"), "utf8"),
    ) as { crons: Array<{ path: string; schedule: string }> };
    expect(vercelConfig.crons.map((c) => c.path)).toEqual([
      "/api/cron/committer",
      "/api/cron/reputation-snapshot",
      "/api/cron/distribute-pools",
      "/api/cron/distribute-pools?backup=1",
    ]);
  });
});
