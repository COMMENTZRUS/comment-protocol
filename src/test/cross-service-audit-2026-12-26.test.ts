import fs from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import nacl from "tweetnacl";
import { encodeBase58 } from "@commentzrus/protocol-sdk";

const mockPrisma = vi.hoisted(() => ({
  user: {
    findUnique: vi.fn(),
    findMany: vi.fn(),
    update: vi.fn(),
    create: vi.fn(),
  },
  comment: {
    findMany: vi.fn(),
  },
  poolExternalRanking: {
    upsert: vi.fn(),
  },
  prizePool: {
    findMany: vi.fn(async () => []),
  },
}));

const mockReputation = vi.hoisted(() => ({
  getReputationPassport: vi.fn(),
  HUMANITY_TIER_PRIVY_AUTH: 1,
}));

const mockBadges = vi.hoisted(() => ({
  computeUserBadges: vi.fn(),
  microUsdcToUsdc: vi.fn((micro: bigint) => Number(micro) / 1_000_000),
  toEarnedEmojiBadges: vi.fn(() => []),
}));

const mockPoolService = vi.hoisted(() => ({
  ensurePrizePool: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({ prisma: mockPrisma }));
vi.mock("@/lib/protocol/reputation", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/protocol/reputation")>();
  return {
    ...actual,
    getReputationPassport: mockReputation.getReputationPassport,
  };
});
vi.mock("@/lib/badges", () => mockBadges);
vi.mock("@/lib/prize-pools/service", () => mockPoolService);
vi.mock("@/lib/privy", () => ({
  verifyPrivyUserOwnsSolanaWallet: vi.fn(async () => false),
  getPrivyUserEthWallets: vi.fn(async () => []),
}));
vi.mock("@/lib/rate-limit", () => ({
  checkRateLimit: vi.fn(async () => ({ allowed: true, retryAfterSeconds: 0 })),
  getClientIp: vi.fn(() => "127.0.0.1"),
  rateLimitResponse: vi.fn(),
}));

import { GET as getReputationRoute } from "@/app/api/v1/reputation/[wallet]/route";
import { GET as getUserCommentsRoute } from "@/app/api/users/[username]/comments/route";
import { POST as syncRankingsRoute } from "@/app/api/v1/pools/sync-rankings/route";
import { OPTIONS as tipDestOptionsRoute } from "@/app/api/wallets/me/tip-destination/route";
import { isValidEthAddress } from "@/lib/protocol/signature";
import { v1CorsHeaders } from "@/lib/protocol/cors";
import { getUserPublicProfile } from "@/lib/user-comment-history";

describe("2026-12-26 cross-service audit fixes (H-11, H-12, H-10, M-29, L-14)", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.clearAllMocks();
    process.env = { ...originalEnv };
    delete process.env.L2_RANKING_SYNC_SECRET;
    delete process.env.L2_SYNC_SECRET;
    delete process.env.PROTOCOL_ADMIN_SECRET;
    delete process.env.CRON_SECRET;
    delete process.env.COMMITTER_CRON_SECRET;
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it("H-11: validates EVM addresses and accepts both Solana and 0x... wallets on GET /api/v1/reputation/[wallet]", async () => {
    const solWallet = encodeBase58(nacl.sign.keyPair().publicKey);
    const ethLower = "0x9b67fe40e2b4cec4922c7a9186fd3d621021e219";
    const ethChecksum = "0x9B67fE40E2b4CEC4922c7A9186fd3D621021E219";

    expect(isValidEthAddress(ethLower)).toBe(true);
    expect(isValidEthAddress(ethChecksum)).toBe(true);
    expect(isValidEthAddress(solWallet)).toBe(false);
    expect(isValidEthAddress("0x1234")).toBe(false);
    expect(isValidEthAddress("0x" + "g".repeat(40))).toBe(false);
    expect(isValidEthAddress("0x" + "a".repeat(41))).toBe(false);
    expect(isValidEthAddress(` ${ethLower}`)).toBe(false);
    expect(isValidEthAddress(ethLower.slice(2))).toBe(false);

    // 1. Valid Solana wallet succeeds with CORS + latent:false
    mockReputation.getReputationPassport.mockResolvedValueOnce({
      wallet: solWallet,
      username: "sol_alice",
      verifiedHuman: true,
      humanityVerified: true,
      gitcoinVerified: false,
      humanityTier: 3,
    });
    const solRes = await getReputationRoute(
      new NextRequest(`https://www.commentprotocol.com/api/v1/reputation/${solWallet}`, {
        headers: { Origin: "https://topnews.network" },
      }),
      { params: Promise.resolve({ wallet: solWallet }) },
    );
    expect(solRes.status).toBe(200);
    // H-13: Unauthenticated public cached GET emits ACAO: * and omits Origin from Vary
    expect(solRes.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(await solRes.json()).toMatchObject({
      wallet: solWallet,
      username: "sol_alice",
      humanityVerified: true,
      latent: false,
    });
    expect(mockReputation.getReputationPassport).toHaveBeenCalledWith(solWallet);

    // 2. Valid 0x... Ethereum wallet succeeds for Gitcoin Passport / Humanity Protocol lookups
    mockReputation.getReputationPassport.mockResolvedValueOnce({
      wallet: ethChecksum,
      username: "evm_bob",
      verifiedHuman: true,
      humanityVerified: false,
      gitcoinVerified: true,
      gitcoinScore: 28.4,
      humanityTier: 3,
    });
    const ethRes = await getReputationRoute(
      new NextRequest(`https://www.commentprotocol.com/api/v1/reputation/${ethChecksum}`, {
        headers: { Origin: "https://topnews.network" },
      }),
      { params: Promise.resolve({ wallet: ethChecksum }) },
    );
    expect(ethRes.status).toBe(200);
    expect(ethRes.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(await ethRes.json()).toMatchObject({
      wallet: ethChecksum,
      username: "evm_bob",
      gitcoinVerified: true,
      gitcoinScore: 28.4,
      latent: false,
    });
    expect(mockReputation.getReputationPassport).toHaveBeenCalledWith(ethChecksum);

    // 3. Valid 0x... Ethereum wallet with no matching user returns 404 (not 400)
    mockReputation.getReputationPassport.mockResolvedValueOnce(null);
    const ethMissRes = await getReputationRoute(
      new NextRequest(`https://www.commentprotocol.com/api/v1/reputation/${ethLower}`, {
        headers: { Origin: "https://topnews.network" },
      }),
      { params: Promise.resolve({ wallet: ethLower }) },
    );
    expect(ethMissRes.status).toBe(404);

    // 4. Invalid strings are rejected with 400 without calling getReputationPassport
    mockReputation.getReputationPassport.mockClear();
    for (const bad of ["not-a-wallet", "0x1234", "0x" + "z".repeat(40), "0x" + "a".repeat(39)]) {
      const badRes = await getReputationRoute(
        new NextRequest(`https://www.commentprotocol.com/api/v1/reputation/${bad}`, {
          headers: { Origin: "https://topnews.network" },
        }),
        { params: Promise.resolve({ wallet: bad }) },
      );
      expect(badRes.status).toBe(400);
      expect(badRes.headers.get("Access-Control-Allow-Origin")).toBe("https://topnews.network");
    }
    expect(mockReputation.getReputationPassport).not.toHaveBeenCalled();
  });

  it("H-12: surfaces top-level totalComments from badgeCatalog on getUserPublicProfile and GET /api/users/[username]/comments", async () => {
    const createdAt = new Date("2026-01-15T12:00:00.000Z");
    const mockUser = {
      id: "u-comments-1",
      username: "alice",
      about: "bio",
      karma: 42,
      reputationMicroUsdc: BigInt(15_000_000),
      createdAt,
    };
    const mockCommentRow = {
      id: "c-1",
      body: "Web comment",
      createdAt,
      score: 3,
      parentId: null,
      domainId: "d-1",
      pageUrl: null,
      domain: { hostname: "example.com" },
      memeId: null,
      meme: null,
      podcastId: null,
      podcast: null,
      mapPlaceId: null,
      mapPlace: null,
      starObjectId: null,
      starObject: null,
      kalshiMarketId: null,
      kalshiMarket: null,
      chainTransactionId: null,
      chainTransaction: null,
    };
    const mockBadgeCatalog = {
      username: "alice",
      badges: [],
      unlockedCount: 2,
      totalCount: 41,
      streakDays: 5,
      longestStreakDays: 10,
      totalComments: 137, // 1 web comment + 136 protocol comments across surfaces
      karma: 42,
      reputationUsdc: 15,
      twitterConnected: false,
      twitterUsername: null,
      walletConnected: true,
      humanityVerified: true,
      humanityVerifiedAt: null,
      humanityConfigured: true,
      gitcoinVerified: false,
      gitcoinScore: null,
      gitcoinVerifiedAt: null,
      gitcoinConfigured: true,
      og69Verified: false,
    };

    mockPrisma.user.findUnique.mockResolvedValue(mockUser);
    mockPrisma.comment.findMany.mockResolvedValue([mockCommentRow]);
    mockBadges.computeUserBadges.mockResolvedValue(mockBadgeCatalog);

    const profile = await getUserPublicProfile("alice");
    expect(profile).not.toBeNull();
    expect(profile!.totalComments).toBe(137);
    expect(profile!.badgeCatalog.totalComments).toBe(137);
    expect(profile!.comments).toHaveLength(1);

    const res = await getUserCommentsRoute(
      new NextRequest("https://www.commentprotocol.com/api/users/alice/comments"),
      { params: Promise.resolve({ username: "alice" }) },
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as Record<string, unknown>;
    expect(json.totalComments).toBe(137);
    expect((json.badgeCatalog as { totalComments: number }).totalComments).toBe(137);
    expect(Array.isArray(json.comments)).toBe(true);
    expect((json.comments as unknown[]).length).toBe(1);
  });

  it("H-10 (sync-rankings): enforces 24-character minimum secret length on POST /api/v1/pools/sync-rankings", async () => {
    const payload = JSON.stringify({
      appId: "topnews",
      epochDate: "2026-12-25",
      boards: [{ topicKey: "topnews:crypto", entries: [] }],
    });

    // 1. 23-char L2_RANKING_SYNC_SECRET is rejected (401)
    process.env.L2_RANKING_SYNC_SECRET = "12345678901234567890123";
    const shortDedicatedRes = await syncRankingsRoute(
      new NextRequest("https://www.commentprotocol.com/api/v1/pools/sync-rankings", {
        method: "POST",
        headers: {
          Authorization: "Bearer 12345678901234567890123",
          "Content-Type": "application/json",
        },
        body: payload,
      }),
    );
    expect(shortDedicatedRes.status).toBe(401);

    // 2. 23-char CRON_SECRET fallback is also rejected (no verifyCronBearer length bypass)
    delete process.env.L2_RANKING_SYNC_SECRET;
    process.env.CRON_SECRET = "cron-secret-23-chars-!!";
    const shortCronRes = await syncRankingsRoute(
      new NextRequest("https://www.commentprotocol.com/api/v1/pools/sync-rankings", {
        method: "POST",
        headers: {
          Authorization: "Bearer cron-secret-23-chars-!!",
          "Content-Type": "application/json",
        },
        body: payload,
      }),
    );
    expect(shortCronRes.status).toBe(401);

    // 3. 24-char L2_RANKING_SYNC_SECRET succeeds (200)
    delete process.env.CRON_SECRET;
    process.env.L2_RANKING_SYNC_SECRET = "123456789012345678901234";
    mockPoolService.ensurePrizePool.mockResolvedValueOnce({ id: "pool-crypto" });
    mockPrisma.poolExternalRanking.upsert.mockResolvedValueOnce({});
    const validRes = await syncRankingsRoute(
      new NextRequest("https://www.commentprotocol.com/api/v1/pools/sync-rankings", {
        method: "POST",
        headers: {
          Authorization: "Bearer 123456789012345678901234",
          "Content-Type": "application/json",
        },
        body: payload,
      }),
    );
    expect(validRes.status).toBe(200);
  });

  it("M-29: allows PUT in CORS Access-Control-Allow-Methods for cross-origin tip-destination preflights", async () => {
    const headers = v1CorsHeaders("https://topnews.network") as Record<string, string>;
    expect(headers["Access-Control-Allow-Origin"]).toBe("https://topnews.network");
    expect(headers["Access-Control-Allow-Methods"]).toBe(
      "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    );

    const preflightRes = await tipDestOptionsRoute(
      new NextRequest("https://www.commentprotocol.com/api/wallets/me/tip-destination", {
        method: "OPTIONS",
        headers: {
          Origin: "https://topnews.network",
          "Access-Control-Request-Method": "PUT",
        },
      }),
    );
    expect(preflightRes.status).toBe(204);
    expect(preflightRes.headers.get("Access-Control-Allow-Origin")).toBe(
      "https://topnews.network",
    );
    expect(preflightRes.headers.get("Access-Control-Allow-Methods")).toContain("PUT");
  });

  it("L-14 & H-10 (.env.example): pins canonical COMMENT_PROTOCOL_PROGRAM_ID and documents snapshot/L2 sync env vars", () => {
    const envExample = fs.readFileSync(
      path.resolve(process.cwd(), ".env.example"),
      "utf8",
    );
    expect(envExample).toContain(
      "COMMENT_PROTOCOL_PROGRAM_ID=3ft8KQ6hA98SdfH3j8RDVpfpFCHpzoZn4zsVRUzVaPdY",
    );
    expect(envExample).not.toContain(
      "COMMENT_PROTOCOL_PROGRAM_ID=6T9t151KH4VKSVhPkmDmPp8vbqBe7Wyd8YEXnNkFZXGA",
    );
    expect(envExample).toContain("TOPNEWS_API_URL");
    expect(envExample).toContain("TOPNEWS_SNAPSHOT_FEED_SECRET");
    expect(envExample).toContain("L2_RANKING_SYNC_SECRET");
    expect(envExample).toContain("24");
  });
});
