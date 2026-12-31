import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockPrisma = vi.hoisted(() => ({
  user: {
    findUnique: vi.fn(),
    findMany: vi.fn(),
    update: vi.fn(),
  },
  comment: {
    count: vi.fn(),
    groupBy: vi.fn(),
  },
  protocolComment: {
    count: vi.fn(),
    groupBy: vi.fn(),
  },
  humanityOAuthState: {
    findUnique: vi.fn(),
    create: vi.fn(),
    deleteMany: vi.fn(),
  },
}));

const mockPrivy = vi.hoisted(() => ({
  fetchPrivyUserAccountsStrict: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: mockPrisma,
}));

vi.mock("@/lib/privy", () => ({
  fetchPrivyUserAccountsStrict: mockPrivy.fetchPrivyUserAccountsStrict,
}));

import {
  HUMANITY_TIER_VERIFIED_HUMAN,
  HUMANITY_TIER_WORLD_ID,
} from "@/lib/protocol/humanity";
import {
  completeHumanityVerification,
  deriveCodeChallenge,
  hasActiveHumanityVerification,
  HUMANITY_FALLBACK_TTL_MS,
  HumanityError,
  sanitizeReturnToPath,
  startHumanityVerification,
} from "@/lib/poh/humanity-protocol";
import {
  GITCOIN_FALLBACK_TTL_MS,
  GitcoinPassportError,
  hasActiveGitcoinVerification,
  verifyGitcoinPassportForUser,
} from "@/lib/poh/gitcoin-passport";
import {
  filterPrizePoolEligibleUserIds,
  getHumanVerificationStatus,
  HUMAN_VERIFICATION_COMMENT_THRESHOLD,
} from "@/lib/poh/human-verification";

function toBase64Url(input: string): string {
  return Buffer.from(input, "utf8")
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

describe("Proof of Humanity parity (Humanity Protocol + Gitcoin Passport + 100-comment gate)", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.clearAllMocks();
    process.env = { ...originalEnv };
    process.env.HUMANITY_CLIENT_ID = "cp_humanity_client_test";
    process.env.HUMANITY_CLIENT_SECRET = "cp_humanity_secret_test";
    process.env.HUMANITY_ENVIRONMENT = "production";
    process.env.GITCOIN_PASSPORT_API_KEY = "cp_gitcoin_key_test";
    process.env.GITCOIN_PASSPORT_SCORER_ID = "9999";
    process.env.GITCOIN_PASSPORT_THRESHOLD = "20";
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.env = { ...originalEnv };
  });

  it("exports canonical constants and tier aliases", () => {
    expect(HUMAN_VERIFICATION_COMMENT_THRESHOLD).toBe(100);
    expect(HUMANITY_TIER_VERIFIED_HUMAN).toBe(3);
    expect(HUMANITY_TIER_WORLD_ID).toBe(3);
  });

  it("validates hasActiveHumanityVerification and hasActiveGitcoinVerification with expiry", () => {
    const future = new Date(Date.now() + 86_400_000);
    const past = new Date(Date.now() - 1_000);

    expect(hasActiveHumanityVerification(null)).toBe(false);
    expect(hasActiveHumanityVerification({ humanityVerified: false })).toBe(false);
    expect(
      hasActiveHumanityVerification({ humanityVerified: true, humanityExpiresAt: null })
    ).toBe(true);
    expect(
      hasActiveHumanityVerification({ humanityVerified: true, humanityExpiresAt: future })
    ).toBe(true);
    expect(
      hasActiveHumanityVerification({ humanityVerified: true, humanityExpiresAt: past })
    ).toBe(false);

    expect(hasActiveGitcoinVerification(null)).toBe(false);
    expect(hasActiveGitcoinVerification({ gitcoinVerified: false })).toBe(false);
    expect(
      hasActiveGitcoinVerification({ gitcoinVerified: true, gitcoinExpiresAt: null })
    ).toBe(true);
    expect(
      hasActiveGitcoinVerification({ gitcoinVerified: true, gitcoinExpiresAt: future })
    ).toBe(true);
    expect(
      hasActiveGitcoinVerification({ gitcoinVerified: true, gitcoinExpiresAt: past })
    ).toBe(false);
  });

  it("sanitizes returnTo paths against open redirects", () => {
    expect(sanitizeReturnToPath("/profile")).toBe("/profile");
    expect(sanitizeReturnToPath("/thread/example.com?tab=top")).toBe(
      "/thread/example.com?tab=top"
    );
    expect(sanitizeReturnToPath("https://evil.com/phish")).toBe("/profile");
    expect(sanitizeReturnToPath("//evil.com/phish")).toBe("/profile");
    expect(sanitizeReturnToPath("/\\evil.com")).toBe("/profile");
    expect(sanitizeReturnToPath("/foo\\bar")).toBe("/profile");
  });

  it("returns exact HumanVerificationStatus shape and enforces 100-comment threshold", async () => {
    const verifiedAt = new Date("2026-12-20T00:00:00Z");
    const expiresAt = new Date(Date.now() + 86_400_000);

    // Unverified with 99 comments (60 web + 39 protocol) -> eligible
    mockPrisma.user.findUnique.mockResolvedValueOnce({
      id: "u_99",
      walletAddress: null,
      ethWalletAddress: null,
      humanityVerified: false,
      humanityVerifiedAt: null,
      humanityExpiresAt: null,
      gitcoinVerified: false,
      gitcoinScore: null,
      gitcoinVerifiedAt: null,
      gitcoinExpiresAt: null,
    });
    mockPrisma.comment.count.mockResolvedValueOnce(60);
    mockPrisma.protocolComment.count.mockResolvedValueOnce(39);

    const status99 = await getHumanVerificationStatus("u_99");
    expect(status99).toEqual({
      threshold: 100,
      commentCount: 99,
      remainingFreeComments: 1,
      required: false,
      verified: false,
      eligibleForPrizePools: true,
      provider: null,
      humanityVerified: false,
      humanityVerifiedAt: null,
      humanityExpiresAt: null,
      humanityConfigured: true,
      gitcoinVerified: false,
      gitcoinScore: null,
      gitcoinVerifiedAt: null,
      gitcoinExpiresAt: null,
      gitcoinConfigured: true,
      gitcoinThreshold: 20,
      worldIdVerified: false,
    });

    // Unverified with 100 comments -> required=true, eligibleForPrizePools=false
    mockPrisma.user.findUnique.mockResolvedValueOnce({
      id: "u_100",
      walletAddress: null,
      ethWalletAddress: null,
      humanityVerified: false,
      humanityVerifiedAt: null,
      humanityExpiresAt: null,
      gitcoinVerified: false,
      gitcoinScore: null,
      gitcoinVerifiedAt: null,
      gitcoinExpiresAt: null,
    });
    mockPrisma.comment.count.mockResolvedValueOnce(40);
    mockPrisma.protocolComment.count.mockResolvedValueOnce(60);

    const status100 = await getHumanVerificationStatus("u_100");
    expect(status100.commentCount).toBe(100);
    expect(status100.remainingFreeComments).toBe(0);
    expect(status100.required).toBe(true);
    expect(status100.eligibleForPrizePools).toBe(false);

    // Verified with both Humanity + Gitcoin past 100 comments -> provider="both", eligible=true
    mockPrisma.user.findUnique.mockResolvedValueOnce({
      id: "u_both",
      walletAddress: null,
      ethWalletAddress: null,
      humanityVerified: true,
      humanityVerifiedAt: verifiedAt,
      humanityExpiresAt: expiresAt,
      gitcoinVerified: true,
      gitcoinScore: 31.25,
      gitcoinVerifiedAt: verifiedAt,
      gitcoinExpiresAt: expiresAt,
    });
    mockPrisma.comment.count.mockResolvedValueOnce(120);
    mockPrisma.protocolComment.count.mockResolvedValueOnce(50);

    const statusBoth = await getHumanVerificationStatus("u_both");
    expect(statusBoth.verified).toBe(true);
    expect(statusBoth.provider).toBe("both");
    expect(statusBoth.required).toBe(false);
    expect(statusBoth.eligibleForPrizePools).toBe(true);
    expect(statusBoth.gitcoinScore).toBe(31.25);
  });

  it("filters prize pool eligible users: <100 allowed, >=100 unverified blocked, >=100 Humanity/Gitcoin allowed", async () => {
    const future = new Date(Date.now() + 86_400_000);
    const past = new Date(Date.now() - 1_000);

    mockPrisma.user.findMany.mockResolvedValueOnce([
      {
        id: "u_under",
        walletAddress: null,
        ethWalletAddress: null,
        humanityVerified: false,
        humanityExpiresAt: null,
        gitcoinVerified: false,
        gitcoinExpiresAt: null,
      },
      {
        id: "u_over_unverified",
        walletAddress: "SolWalletOver1111111111111111111111111111111",
        ethWalletAddress: null,
        humanityVerified: false,
        humanityExpiresAt: null,
        gitcoinVerified: false,
        gitcoinExpiresAt: null,
      },
      {
        id: "u_over_humanity",
        walletAddress: null,
        ethWalletAddress: null,
        humanityVerified: true,
        humanityExpiresAt: future,
        gitcoinVerified: false,
        gitcoinExpiresAt: null,
      },
      {
        id: "u_over_gitcoin",
        walletAddress: null,
        ethWalletAddress: null,
        humanityVerified: false,
        humanityExpiresAt: null,
        gitcoinVerified: true,
        gitcoinExpiresAt: future,
      },
      {
        id: "u_over_expired",
        walletAddress: null,
        ethWalletAddress: null,
        humanityVerified: true,
        humanityExpiresAt: past,
        gitcoinVerified: true,
        gitcoinExpiresAt: past,
      },
    ]);

    mockPrisma.comment.groupBy.mockResolvedValueOnce([
      { userId: "u_under", _count: { _all: 50 } },
      { userId: "u_over_unverified", _count: { _all: 40 } },
      { userId: "u_over_humanity", _count: { _all: 120 } },
      { userId: "u_over_gitcoin", _count: { _all: 110 } },
      { userId: "u_over_expired", _count: { _all: 105 } },
    ]);

    // First call: grouped by userId
    mockPrisma.protocolComment.groupBy.mockResolvedValueOnce([
      { userId: "u_under", _count: { _all: 49 } },
      { userId: "u_over_unverified", _count: { _all: 50 } },
    ]);
    // Second call: unlinked userId=null comments matched by authorWallet (+10 -> total 100!)
    mockPrisma.protocolComment.groupBy.mockResolvedValueOnce([
      {
        authorWallet: "SolWalletOver1111111111111111111111111111111",
        _count: { _all: 10 },
      },
    ]);

    const eligible = await filterPrizePoolEligibleUserIds([
      "u_under",
      "u_over_unverified",
      "u_over_humanity",
      "u_over_gitcoin",
      "u_over_expired",
    ]);

    expect(eligible.has("u_under")).toBe(true);
    expect(eligible.has("u_over_humanity")).toBe(true);
    expect(eligible.has("u_over_gitcoin")).toBe(true);
    expect(eligible.has("u_over_unverified")).toBe(false);
    expect(eligible.has("u_over_expired")).toBe(false);
  });

  it("generates S256 PKCE challenge and stores OAuth state in startHumanityVerification", async () => {
    mockPrisma.humanityOAuthState.deleteMany.mockResolvedValueOnce({ count: 0 });
    mockPrisma.humanityOAuthState.create.mockResolvedValueOnce({});

    const res = await startHumanityVerification("user_pkce", "//evil.com/redirect");
    const url = new URL(res.authorizeUrl);

    expect(url.origin).toBe("https://api.humanity.org");
    expect(url.pathname).toBe("/oauth/authorize");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("redirect_uri")).toBe(
      "https://www.commentprotocol.com/humanity/callback"
    );

    const createdData = mockPrisma.humanityOAuthState.create.mock.calls[0][0].data;
    expect(createdData.userId).toBe("user_pkce");
    expect(createdData.returnTo).toBe("/profile");
    expect(url.searchParams.get("state")).toBe(createdData.state);
    expect(url.searchParams.get("nonce")).toBe(createdData.nonce);
    expect(url.searchParams.get("code_challenge")).toBe(
      deriveCodeChallenge(createdData.codeVerifier)
    );
  });

  it("enforces state binding, nonce check, 90-day fallback TTL, token revocation, and tier 3 upgrade on Humanity completion", async () => {
    const stateRow = {
      state: "state_token_12345",
      userId: "user_hp_1",
      codeVerifier: "verifier_secret_value",
      nonce: "nonce_expected_123",
      returnTo: "/profile",
      expiresAt: new Date(Date.now() + 60_000),
    };

    // 1. Rejects wrong userId
    mockPrisma.humanityOAuthState.findUnique.mockResolvedValueOnce(stateRow);
    await expect(
      completeHumanityVerification("other_user", {
        code: "code_1",
        state: "state_token_12345",
      })
    ).rejects.toMatchObject({ statusCode: 400, code: "HUMANITY_INVALID_STATE" });

    // 2. Rejects already-consumed state (replay race)
    mockPrisma.humanityOAuthState.findUnique.mockResolvedValueOnce(stateRow);
    mockPrisma.humanityOAuthState.deleteMany.mockResolvedValueOnce({ count: 0 });
    await expect(
      completeHumanityVerification("user_hp_1", {
        code: "code_1",
        state: "state_token_12345",
      })
    ).rejects.toMatchObject({ statusCode: 400, code: "HUMANITY_STATE_CONSUMED" });

    // 3. Rejects mismatched JWT nonce
    mockPrisma.humanityOAuthState.findUnique.mockResolvedValueOnce(stateRow);
    mockPrisma.humanityOAuthState.deleteMany.mockResolvedValueOnce({ count: 1 });
    const badIdToken = `${toBase64Url('{"alg":"RS256"}')}.${toBase64Url(
      JSON.stringify({ nonce: "wrong_nonce" })
    )}.sig`;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      if (String(url).endsWith("/oauth/token")) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              access_token: "tok_bad",
              id_token: badIdToken,
              app_scoped_user_id: "hp_uid_1",
            }),
        } as Response;
      }
      return { ok: true, status: 200, text: async () => "{}" } as Response;
    });
    await expect(
      completeHumanityVerification("user_hp_1", {
        code: "code_1",
        state: "state_token_12345",
      })
    ).rejects.toMatchObject({ statusCode: 400, code: "HUMANITY_NONCE_MISMATCH" });

    // 4. Happy path with missing upstream expires_at -> applies 90-day fallback TTL & upgrades tier to 3
    mockPrisma.humanityOAuthState.findUnique.mockResolvedValueOnce(stateRow);
    mockPrisma.humanityOAuthState.deleteMany.mockResolvedValueOnce({ count: 1 });
    mockPrisma.user.findUnique
      .mockResolvedValueOnce(null) // existingOwner check
      .mockResolvedValueOnce({ humanityTier: 1 }); // current user tier
    mockPrisma.user.update.mockResolvedValueOnce({ id: "user_hp_1" });

    const goodIdToken = `${toBase64Url('{"alg":"RS256"}')}.${toBase64Url(
      JSON.stringify({ nonce: "nonce_expected_123" })
    )}.sig`;
    const fetchCalls: Array<{ url: string; body?: string }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const urlStr = String(url);
      fetchCalls.push({
        url: urlStr,
        body: init?.body ? String(init.body) : undefined,
      });
      if (urlStr.endsWith("/oauth/token")) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              access_token: "tok_good",
              id_token: goodIdToken,
              app_scoped_user_id: "hp_uid_unique_1",
              human_id: "human_99",
            }),
        } as Response;
      }
      if (urlStr.endsWith("/v2/presets/batch")) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              results: [{ preset: "palm_verified", value: true, status: "active" }],
            }),
        } as Response;
      }
      return { ok: true, status: 200, text: async () => "{}" } as Response;
    });

    const before = Date.now();
    const res = await completeHumanityVerification("user_hp_1", {
      code: "code_ok",
      state: "state_token_12345",
    });
    const after = Date.now();

    expect(res.ok).toBe(true);
    expect(res.palmVerified).toBe(true);
    const updateArg = mockPrisma.user.update.mock.calls[0][0];
    expect(updateArg.data.humanityVerified).toBe(true);
    expect(updateArg.data.humanityAppScopedUserId).toBe("hp_uid_unique_1");
    expect(updateArg.data.humanityHumanId).toBe("human_99");
    expect(updateArg.data.humanityTier).toBe(3);
    expect(updateArg.data.humanityExpiresAt.getTime()).toBeGreaterThanOrEqual(
      before + HUMANITY_FALLBACK_TTL_MS - 1_000
    );
    expect(updateArg.data.humanityExpiresAt.getTime()).toBeLessThanOrEqual(
      after + HUMANITY_FALLBACK_TTL_MS + 1_000
    );

    const revokeCall = fetchCalls.find((c) => c.url.endsWith("/oauth/revoke"));
    expect(revokeCall).toBeDefined();
    expect(JSON.parse(revokeCall!.body!)).toMatchObject({
      token: "tok_good",
      client_id: "cp_humanity_client_test",
      client_secret: "cp_humanity_secret_test",
    });
  });

  it("verifies Gitcoin Passport with strict passing_score check, 90-day fallback TTL, ownership guard, and tier 3 upgrade", async () => {
    const ownedWallet = "0x1111111111111111111111111111111111111111";
    const foreignWallet = "0x9999999999999999999999999999999999999999";

    mockPrisma.user.findUnique.mockResolvedValueOnce({
      id: "user_gc_1",
      privyDid: "did:privy:gc1",
      ethWalletAddress: ownedWallet,
      humanityTier: 1,
    });
    mockPrivy.fetchPrivyUserAccountsStrict.mockResolvedValueOnce({
      configured: true,
      ok: true,
      summary: {
        twitterConnected: false,
        twitterUsername: null,
        solanaWallets: [],
        evmWallets: [ownedWallet],
      },
    });

    // Rejects unowned preferredAddress with 403
    await expect(
      verifyGitcoinPassportForUser("user_gc_1", foreignWallet)
    ).rejects.toMatchObject({
      statusCode: 403,
      code: "GITCOIN_WALLET_NOT_OWNED",
    });

    // Rejects passing_score=false even when score >= threshold
    mockPrisma.user.findUnique.mockResolvedValueOnce({
      id: "user_gc_1",
      privyDid: "did:privy:gc1",
      ethWalletAddress: ownedWallet,
      humanityTier: 1,
    });
    mockPrivy.fetchPrivyUserAccountsStrict.mockResolvedValueOnce({
      configured: true,
      ok: true,
      summary: {
        twitterConnected: false,
        twitterUsername: null,
        solanaWallets: [],
        evmWallets: [ownedWallet],
      },
    });
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          score: "35.5",
          threshold: "20",
          passing_score: false,
          expiration_timestamp: new Date(Date.now() + 86_400_000).toISOString(),
        }),
    } as Response);

    await expect(verifyGitcoinPassportForUser("user_gc_1")).rejects.toBeInstanceOf(
      GitcoinPassportError
    );

    // Passes with missing expiration_timestamp -> applies 90-day fallback TTL & upgrades tier to 3
    mockPrisma.user.findUnique
      .mockResolvedValueOnce({
        id: "user_gc_1",
        privyDid: "did:privy:gc1",
        ethWalletAddress: ownedWallet,
        humanityTier: 1,
      })
      .mockResolvedValueOnce(null); // Sybil owner check
    mockPrivy.fetchPrivyUserAccountsStrict.mockResolvedValueOnce({
      configured: true,
      ok: true,
      summary: {
        twitterConnected: false,
        twitterUsername: null,
        solanaWallets: [],
        evmWallets: [ownedWallet],
      },
    });
    mockPrisma.user.update.mockResolvedValueOnce({ id: "user_gc_1" });
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          score: "28.4",
          threshold: "20",
          passing_score: true,
          expiration_timestamp: "invalid-date",
        }),
    } as Response);

    const before = Date.now();
    const res = await verifyGitcoinPassportForUser("user_gc_1", ownedWallet);
    const after = Date.now();

    expect(res.ok).toBe(true);
    expect(res.score).toBe(28.4);
    expect(res.threshold).toBe(20);
    expect(res.address).toBe(ownedWallet);
    const updateArg = mockPrisma.user.update.mock.calls[0][0];
    expect(updateArg.data.gitcoinVerified).toBe(true);
    expect(updateArg.data.gitcoinScore).toBe(28.4);
    expect(updateArg.data.gitcoinPassportAddress).toBe(ownedWallet);
    expect(updateArg.data.humanityTier).toBe(3);
    expect(updateArg.data.gitcoinExpiresAt.getTime()).toBeGreaterThanOrEqual(
      before + GITCOIN_FALLBACK_TTL_MS - 1_000
    );
    expect(updateArg.data.gitcoinExpiresAt.getTime()).toBeLessThanOrEqual(
      after + GITCOIN_FALLBACK_TTL_MS + 1_000
    );
    expect(HumanityError).toBeDefined();
  });
});
