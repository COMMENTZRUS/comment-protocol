import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getAuthedDbUser: vi.fn(),
  checkRateLimit: vi.fn(),
  fetchPrivyUserAccountsStrict: vi.fn(),
  prisma: {
    user: {
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn(),
    },
    comment: {
      count: vi.fn(),
      findMany: vi.fn(),
      groupBy: vi.fn(),
    },
    protocolComment: {
      count: vi.fn(),
      findMany: vi.fn(),
      groupBy: vi.fn(),
    },
    commentVote: {
      count: vi.fn(),
      groupBy: vi.fn(),
    },
    memeVote: {
      count: vi.fn(),
      groupBy: vi.fn(),
    },
    protocolCommentVote: {
      count: vi.fn(),
      groupBy: vi.fn(),
    },
    userWalletLedger: {
      groupBy: vi.fn(),
    },
    protocolCommentTip: {
      aggregate: vi.fn(),
      count: vi.fn(),
      findMany: vi.fn(),
      groupBy: vi.fn(),
    },
    protocolCommunityNote: {
      count: vi.fn(),
    },
    protocolReport: {
      count: vi.fn(),
    },
    prizePoolEarning: {
      count: vi.fn(),
      findMany: vi.fn(),
      groupBy: vi.fn(),
    },
    prizePoolDonation: {
      count: vi.fn(),
      groupBy: vi.fn(),
    },
    meme: {
      findMany: vi.fn(),
    },
    domainSponsor: {
      count: vi.fn(),
      groupBy: vi.fn(),
    },
  },
}));

vi.mock("@/lib/prisma", () => ({ prisma: mocks.prisma }));
vi.mock("@/lib/auth-user", () => ({
  getAuthedDbUser: mocks.getAuthedDbUser,
}));
vi.mock("@/lib/rate-limit", () => ({
  checkRateLimit: mocks.checkRateLimit,
  getClientIp: () => "203.0.113.42",
  rateLimitResponse: () =>
    new Response(JSON.stringify({ error: "Rate limited" }), { status: 429 }),
}));
vi.mock("@/lib/privy", () => ({
  fetchPrivyUserAccountsStrict: mocks.fetchPrivyUserAccountsStrict,
}));

import {
  clearStreakCache,
  computeCurrentStreakDays,
  computeStreakFromDates,
  computeStreakSummaryFromTimestamps,
  epochDateForTimestamp,
  toUtcDateKey,
} from "@/lib/streak";
import {
  clearBadgeCaches,
  computeAuthorBadgeSummariesBatch,
  computeUserBadges,
  evaluateUserBadges,
  getEarnedBadges,
  invalidateUserBadgeCache,
  microUsdcToUsdc,
  toEarnedEmojiBadges,
  type UserBadgeMetrics,
} from "@/lib/badges";
import { enrichCommentTreeWithBadges, type CommentNode } from "@/lib/comments";
import { getReputationPassport } from "@/lib/protocol/reputation";
import { GET as getMeBadges } from "@/app/api/v1/users/me/badges/route";
import { GET as getUserBadgesByUsername } from "@/app/api/v1/users/[username]/badges/route";

function emptyMetrics(overrides: Partial<UserBadgeMetrics> = {}): UserBadgeMetrics {
  return {
    twitterConnected: false,
    walletConnected: false,
    hasSolanaWallet: false,
    hasEthereumWallet: false,
    humanityVerified: false,
    gitcoinVerified: false,
    usdcWalletFunded: false,
    onChainPassport: false,
    og69Verified: false,
    hasBioAndEmail: false,
    totalComments: 0,
    karma: 0,
    reputationUsdc: 0,
    tipsSentCount: 0,
    tipsSentUsdc: 0,
    tipsReceivedCount: 0,
    bountiesWonCount: 0,
    bountiesSponsoredCount: 0,
    poolEarningsCount: 0,
    poolDonationsCount: 0,
    submissionsCount: 0,
    maxStoryPoints: 0,
    distinctHubsCount: 0,
    votesCastCount: 0,
    bestStreakDays: 0,
    ...overrides,
  };
}

describe("Unified TopNews-parity streaks, badges, passport & v1 user badges APIs", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearStreakCache();
    clearBadgeCaches();
    mocks.checkRateLimit.mockResolvedValue({ allowed: true, retryAfterSeconds: 0 });
    mocks.fetchPrivyUserAccountsStrict.mockResolvedValue({
      configured: true,
      ok: true,
      summary: {
        twitterConnected: false,
        twitterUsername: null,
        solanaWallets: [],
        evmWallets: [],
      },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("computes UTC date keys, PST epoch dates, and consecutive streak days accurately", () => {
    expect(toUtcDateKey("2026-12-24T23:15:00Z")).toBe("2026-12-24");
    expect(toUtcDateKey("2026-12-24")).toBe("2026-12-24");
    expect(toUtcDateKey("not-a-date")).toBeNull();
    // 07:30 UTC is still the previous PST epoch day (08:00 UTC cutoff)
    expect(epochDateForTimestamp("2026-12-24T07:30:00Z")).toBe("2026-12-23");
    expect(epochDateForTimestamp("2026-12-24T08:00:00Z")).toBe("2026-12-24");

    const now = new Date("2026-12-24T18:00:00Z");

    // Empty input -> 0
    expect(computeCurrentStreakDays([], now)).toBe(0);

    // Consecutive 4 days ending today (with duplicate same-day entries)
    expect(
      computeCurrentStreakDays(
        [
          "2026-12-24T10:00:00Z",
          "2026-12-24T15:00:00Z",
          "2026-12-23T09:00:00Z",
          "2026-12-22T22:00:00Z",
          "2026-12-21T01:00:00Z",
          "2026-12-19T12:00:00Z",
        ],
        now,
      ),
    ).toBe(4);

    // Streak stays alive throughout today when active yesterday
    expect(
      computeCurrentStreakDays(
        ["2026-12-23T20:00:00Z", "2026-12-22T18:00:00Z", "2026-12-21T12:00:00Z"],
        now,
      ),
    ).toBe(3);

    // Gap of 2 days breaks current streak while preserving longestStreak
    const summary = computeStreakSummaryFromTimestamps(
      [
        "2026-12-21T12:00:00Z",
        "2026-12-20T12:00:00Z",
        "2026-12-19T12:00:00Z",
        "2026-12-18T12:00:00Z",
        "2026-12-17T12:00:00Z",
        "2026-12-16T12:00:00Z",
        "2026-12-15T12:00:00Z",
      ],
      now,
    );
    expect(summary.currentStreak).toBe(0);
    expect(summary.longestStreak).toBe(7);
    expect(summary.activeToday).toBe(false);
    expect(summary.activeDaysTotal).toBe(7);

    // computeStreakFromDates accepts YYYY-MM-DD keys directly
    const fromDates = computeStreakFromDates(
      ["2026-12-24", "2026-12-23"],
      new Date("2026-12-24T12:00:00Z"),
    );
    expect(fromDates.currentStreak).toBe(2);
    expect(fromDates.activeToday).toBe(true);
  });

  it("matches the exact 41-badge TopNews catalog across all 5 categories and preserves legacy getEarnedBadges", () => {
    const lockedCatalog = evaluateUserBadges(emptyMetrics());
    expect(lockedCatalog).toHaveLength(41);

    const byCategory = lockedCatalog.reduce<Record<string, number>>((acc, b) => {
      acc[b.category] = (acc[b.category] ?? 0) + 1;
      return acc;
    }, {});
    expect(byCategory).toEqual({
      identity: 9,
      comments: 8,
      reputation: 8,
      economy: 8,
      community: 8,
    });

    const ids = new Set(lockedCatalog.map((b) => b.id));
    for (const expectedId of [
      "x_connected",
      "wallet_connected",
      "verified_human",
      "gitcoin_passport",
      "usdc_human",
      "multichain",
      "onchain_passport",
      "og69_holder",
      "bio_crafted",
      "comments_1",
      "comments_100",
      "comments_5000",
      "karma_10",
      "karma_1000",
      "rep_10",
      "rep_5000",
      "tip_sent_1",
      "tip_received_1",
      "pool_earner",
      "pool_donor",
      "submissions_1",
      "votes_25",
      "streak_7",
      "streak_30",
    ]) {
      expect(ids.has(expectedId)).toBe(true);
    }

    // Interactive action types are set when locked and cleared when unlocked
    const lockedHumanity = lockedCatalog.find((b) => b.id === "verified_human")!;
    expect(lockedHumanity.emoji).toBe("🖐️");
    expect(lockedHumanity.action?.type).toBe("humanity");
    expect(lockedHumanity.howToEarn.length).toBeGreaterThan(10);

    const lockedGitcoin = lockedCatalog.find((b) => b.id === "gitcoin_passport")!;
    expect(lockedGitcoin.emoji).toBe("🪪");
    expect(lockedGitcoin.action?.type).toBe("gitcoin");

    const unlockedCatalog = evaluateUserBadges(
      emptyMetrics({
        twitterConnected: true,
        walletConnected: true,
        hasSolanaWallet: true,
        hasEthereumWallet: true,
        humanityVerified: true,
        gitcoinVerified: true,
        og69Verified: true,
        totalComments: 12,
        reputationUsdc: 150,
        bestStreakDays: 9,
      }),
    );
    const earned = toEarnedEmojiBadges(unlockedCatalog);
    const earnedIds = new Set(earned.map((b) => b.id));
    expect(earnedIds.has("x_connected")).toBe(true);
    expect(earnedIds.has("wallet_connected")).toBe(true);
    expect(earnedIds.has("multichain")).toBe(true);
    expect(earnedIds.has("verified_human")).toBe(true);
    expect(earnedIds.has("gitcoin_passport")).toBe(true);
    expect(earnedIds.has("og69_holder")).toBe(true);
    expect(earnedIds.has("comments_1")).toBe(true);
    expect(earnedIds.has("comments_10")).toBe(true);
    expect(earnedIds.has("comments_50")).toBe(false);
    expect(earnedIds.has("rep_10")).toBe(true);
    expect(earnedIds.has("rep_100")).toBe(true);
    expect(earnedIds.has("streak_7")).toBe(true);
    expect(earnedIds.has("streak_30")).toBe(false);

    // Unlocked badges clear their interactive action prompt
    expect(
      unlockedCatalog.find((b) => b.id === "verified_human")?.action,
    ).toBeUndefined();

    // Legacy getEarnedBadges remains backwards-compatible
    const legacy = getEarnedBadges(200);
    expect(legacy.some((b) => b.key === "fact-checker")).toBe(true);
    expect(legacy.every((b) => b.key && b.label && b.emoji)).toBe(true);
    expect(microUsdcToUsdc(BigInt(12_500_000))).toBe(12.5);
  });

  it("batch-computes author badge summaries keyed by userId, walletAddress, and username with 60s TTL caching", async () => {
    const solWallet = "6T9t151KH4VKSVhPkmDmPp8vbqBe7Wyd8YEXnNkFZXGA";
    const future = new Date(Date.now() + 86_400_000);
    const now = new Date();
    const yesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000);

    mocks.prisma.user.findMany.mockResolvedValue([
      {
        id: "user-1",
        privyDid: "did:privy:alice",
        username: "Alice",
        about: "Builder",
        email: "alice@example.com",
        karma: 120,
        walletAddress: solWallet,
        ethWalletAddress: "0x1111111111111111111111111111111111111111",
        reputationMicroUsdc: BigInt(150_000_000),
        tipJarMicroUsdc: BigInt(0),
        onChainProfilePda: "Pda1111111111111111111111111111111111111111",
        humanityVerified: true,
        humanityExpiresAt: future,
        gitcoinVerified: true,
        gitcoinExpiresAt: future,
        og69Verified: true,
      },
    ]);
    mocks.prisma.comment.groupBy.mockResolvedValue([
      { userId: "user-1", _count: { _all: 5 } },
    ]);
    mocks.prisma.protocolComment.groupBy
      .mockResolvedValueOnce([{ userId: "user-1", _count: { _all: 6 } }])
      .mockResolvedValueOnce([]);
    mocks.prisma.commentVote.groupBy.mockResolvedValue([]);
    mocks.prisma.memeVote.groupBy.mockResolvedValue([]);
    mocks.prisma.protocolCommentVote.groupBy.mockResolvedValue([]);
    mocks.prisma.userWalletLedger.groupBy.mockResolvedValue([]);
    mocks.prisma.protocolCommentTip.groupBy
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    mocks.prisma.prizePoolEarning.groupBy.mockResolvedValue([]);
    mocks.prisma.prizePoolDonation.groupBy.mockResolvedValue([]);
    mocks.prisma.meme.findMany.mockResolvedValue([]);
    mocks.prisma.domainSponsor.groupBy.mockResolvedValue([]);
    mocks.prisma.protocolComment.findMany
      .mockResolvedValueOnce([]) // distinct categories
      .mockResolvedValueOnce([
        { userId: "user-1", authorWallet: solWallet, createdAt: now },
        { userId: "user-1", authorWallet: solWallet, createdAt: yesterday },
      ]); // streak timestamps
    mocks.prisma.comment.findMany.mockResolvedValue([]);
    mocks.fetchPrivyUserAccountsStrict.mockResolvedValue({
      configured: true,
      ok: true,
      summary: {
        twitterConnected: true,
        twitterUsername: "alice_x",
        solanaWallets: [solWallet],
        evmWallets: ["0x1111111111111111111111111111111111111111"],
      },
    });

    const summaryMap = await computeAuthorBadgeSummariesBatch([
      { userId: "user-1", walletAddress: solWallet, username: "Alice" },
    ]);

    const byId = summaryMap.get("user-1");
    expect(byId).toBeDefined();
    expect(summaryMap.get(solWallet.toLowerCase())).toEqual(byId);
    expect(summaryMap.get("alice")).toEqual(byId);
    expect(byId!.humanityVerified).toBe(true);
    expect(byId!.gitcoinVerified).toBe(true);
    expect(byId!.og69Verified).toBe(true);
    // M-14: OG69 verified users receive +$100,000 ($100k) reputation boost on top of $150 funded.
    expect(byId!.reputationUsdc).toBe(100150);
    expect(byId!.streakDays).toBe(2);
    expect(byId!.badges.some((b) => b.id === "verified_human")).toBe(true);
    expect(byId!.badges.some((b) => b.id === "gitcoin_passport")).toBe(true);
    expect(byId!.badges.some((b) => b.id === "og69_holder")).toBe(true);
    expect(byId!.badges.some((b) => b.id === "comments_10")).toBe(true);

    // Enrich comment tree attaches summary and upgrades humanityTier to 3
    const tree: CommentNode[] = [
      {
        id: "c1",
        body: "hello",
        createdAt: now.toISOString(),
        parentId: null,
        authorLabel: "Alice",
        authorUsername: "Alice",
        authorUserId: "user-1",
        score: 3,
        humanityTier: 1,
        children: [],
      },
    ];
    enrichCommentTreeWithBadges(tree, summaryMap);
    expect(tree[0].authorHumanityVerified).toBe(true);
    expect(tree[0].authorGitcoinVerified).toBe(true);
    expect(tree[0].authorOg69Verified).toBe(true);
    expect(tree[0].authorStreakDays).toBe(2);
    expect(tree[0].authorReputationUsdc).toBe(100150);
    expect(tree[0].humanityTier).toBe(3);

    // Second call hits 60s TTL cache (no new groupBy calls)
    const commentGroupByCallsBefore = mocks.prisma.comment.groupBy.mock.calls.length;
    await computeAuthorBadgeSummariesBatch([{ userId: "user-1" }]);
    expect(mocks.prisma.comment.groupBy.mock.calls.length).toBe(
      commentGroupByCallsBefore,
    );

    invalidateUserBadgeCache("user-1");
  });

  it("enriches getReputationPassport with PoH, streak, badges, and tier 3 upgrade", async () => {
    const solWallet = "6T9t151KH4VKSVhPkmDmPp8vbqBe7Wyd8YEXnNkFZXGA";
    const future = new Date(Date.now() + 86_400_000);
    const verifiedAt = new Date("2026-12-20T00:00:00Z");

    const userRow = {
      id: "user-pass",
      privyDid: "did:privy:pass",
      username: "bob",
      about: null,
      email: null,
      karma: 25,
      walletAddress: solWallet,
      ethWalletAddress: null,
      reputationMicroUsdc: BigInt(20_000_000),
      tipJarMicroUsdc: BigInt(0),
      protocolReputationScore: 14,
      agentReputationScore: 0,
      humanityTier: 1,
      categoryReputation: { crypto: 4 },
      onChainProfilePda: "PdaBob1111111111111111111111111111111111111",
      humanityVerified: false,
      humanityVerifiedAt: null,
      humanityExpiresAt: null,
      gitcoinVerified: true,
      gitcoinScore: 27.5,
      gitcoinVerifiedAt: verifiedAt,
      gitcoinExpiresAt: future,
      og69Verified: false,
    };

    mocks.prisma.user.findFirst.mockResolvedValueOnce(userRow);
    mocks.prisma.user.findUnique.mockResolvedValueOnce(userRow);
    // H-V4-30: getReputationPassport uses count + groupBy + aggregate instead of findMany
    mocks.prisma.protocolComment.count
      .mockResolvedValueOnce(1) // getReputationPassport
      .mockResolvedValueOnce(1); // computeUserBadges
    mocks.prisma.protocolComment.groupBy.mockResolvedValueOnce([
      { appId: "topnews" },
    ]);
    mocks.prisma.protocolComment.findMany
      .mockResolvedValueOnce([]) // distinct categories (computeUserBadges)
      .mockResolvedValueOnce([]); // streak protocol comments (computeUserBadges)
    mocks.prisma.protocolCommunityNote.count.mockResolvedValueOnce(0);
    mocks.prisma.protocolReport.count.mockResolvedValueOnce(0);
    mocks.prisma.comment.count.mockResolvedValueOnce(2);
    mocks.prisma.commentVote.count.mockResolvedValueOnce(0);
    mocks.prisma.memeVote.count.mockResolvedValueOnce(0);
    mocks.prisma.protocolCommentVote.count.mockResolvedValueOnce(0);
    mocks.prisma.userWalletLedger.groupBy.mockResolvedValueOnce([]);
    mocks.prisma.protocolCommentTip.aggregate
      .mockResolvedValueOnce({
        _count: { _all: 0 },
        _sum: { amountLamports: null },
      }) // getReputationPassport
      .mockResolvedValueOnce({
        _count: { _all: 0 },
        _sum: { amountMicroUsdc: null },
      }); // computeUserBadges
    mocks.prisma.protocolCommentTip.count.mockResolvedValueOnce(0);
    mocks.prisma.prizePoolEarning.count.mockResolvedValueOnce(0);
    mocks.prisma.prizePoolDonation.count.mockResolvedValueOnce(0);
    mocks.prisma.prizePoolEarning.findMany.mockResolvedValueOnce([]);
    mocks.prisma.meme.findMany.mockResolvedValueOnce([]);
    mocks.prisma.domainSponsor.count.mockResolvedValueOnce(0);
    mocks.prisma.comment.findMany.mockResolvedValue([]);

    const passport = await getReputationPassport(solWallet);
    expect(passport).not.toBeNull();
    expect(passport!.username).toBe("bob");
    expect(passport!.humanityTier).toBe(3);
    expect(passport!.verifiedHuman).toBe(true);
    expect(passport!.gitcoinVerified).toBe(true);
    expect(passport!.gitcoinScore).toBe(27.5);
    expect(passport!.reputationUsdc).toBe(20);
    expect(passport!.badges.some((b) => b.id === "gitcoin_passport")).toBe(true);
    expect(passport!.badges.some((b) => b.id === "onchain_passport")).toBe(true);
    expect(passport!.badgeCatalog?.totalCount).toBe(41);
  });

  it("serves CORS-enabled /api/v1/users/me/badges and /api/v1/users/[username]/badges", async () => {
    mocks.getAuthedDbUser.mockResolvedValueOnce(null);
    const unauth = await getMeBadges(
      new NextRequest("https://www.commentprotocol.com/api/v1/users/me/badges", {
        headers: { origin: "https://topnews.network" },
      }),
    );
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get("access-control-allow-origin")).toBe(
      "https://topnews.network",
    );

    mocks.prisma.user.findFirst.mockResolvedValueOnce(null);
    const notFound = await getUserBadgesByUsername(
      new NextRequest(
        "https://www.commentprotocol.com/api/v1/users/nobody/badges",
        { headers: { origin: "https://topnews.network" } },
      ),
      { params: Promise.resolve({ username: "nobody" }) },
    );
    expect(notFound.status).toBe(404);
    expect(notFound.headers.get("access-control-allow-origin")).toBe(
      "https://topnews.network",
    );

    // Public user badges route returns 200 with full UserBadgesResponse
    const userRow = {
      id: "user-pub",
      privyDid: "did:privy:pub",
      username: "charlie",
      about: null,
      email: null,
      karma: 15,
      walletAddress: null,
      ethWalletAddress: null,
      reputationMicroUsdc: BigInt(0),
      tipJarMicroUsdc: BigInt(0),
      onChainProfilePda: null,
      humanityVerified: false,
      humanityVerifiedAt: null,
      humanityExpiresAt: null,
      gitcoinVerified: false,
      gitcoinScore: null,
      gitcoinVerifiedAt: null,
      gitcoinExpiresAt: null,
      og69Verified: false,
    };
    mocks.prisma.user.findFirst.mockResolvedValueOnce({
      id: "user-pub",
      username: "charlie",
    });
    mocks.prisma.user.findUnique.mockResolvedValueOnce(userRow);
    mocks.prisma.comment.count.mockResolvedValueOnce(1);
    mocks.prisma.protocolComment.count.mockResolvedValueOnce(0);
    mocks.prisma.commentVote.count.mockResolvedValueOnce(0);
    mocks.prisma.memeVote.count.mockResolvedValueOnce(0);
    mocks.prisma.protocolCommentVote.count.mockResolvedValueOnce(0);
    mocks.prisma.userWalletLedger.groupBy.mockResolvedValueOnce([]);
    mocks.prisma.protocolCommentTip.aggregate.mockResolvedValueOnce({
      _count: { _all: 0 },
      _sum: { amountMicroUsdc: null },
    });
    mocks.prisma.prizePoolEarning.count.mockResolvedValueOnce(0);
    mocks.prisma.prizePoolDonation.count.mockResolvedValueOnce(0);
    mocks.prisma.prizePoolEarning.findMany.mockResolvedValueOnce([]);
    mocks.prisma.meme.findMany.mockResolvedValueOnce([]);
    mocks.prisma.domainSponsor.count.mockResolvedValueOnce(0);
    mocks.prisma.protocolComment.findMany.mockResolvedValue([]);
    mocks.prisma.comment.findMany.mockResolvedValue([]);

    const okRes = await getUserBadgesByUsername(
      new NextRequest(
        "https://www.commentprotocol.com/api/v1/users/Charlie/badges",
        { headers: { origin: "https://topnews.network" } },
      ),
      { params: Promise.resolve({ username: "Charlie" }) },
    );
    expect(okRes.status).toBe(200);
    const body = await okRes.json();
    expect(body.username).toBe("charlie");
    expect(body.totalCount).toBe(41);
    expect(body.unlockedCount).toBeGreaterThanOrEqual(2); // comments_1 + karma_10
    expect(computeUserBadges).toBeDefined();
  });
});
