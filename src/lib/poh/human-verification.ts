import { prisma } from "@/lib/prisma";
import {
  HUMANITY_TIER_PRIVY_AUTH,
  HUMANITY_TIER_VERIFIED_HUMAN,
} from "@/lib/protocol/humanity";
import {
  getGitcoinPassportConfig,
  hasActiveGitcoinVerification,
  isGitcoinPassportConfigured,
} from "./gitcoin-passport";
import {
  hasActiveHumanityVerification,
  isHumanityConfigured,
} from "./humanity-protocol";

/**
 * After 100 total comments (web + protocol), Proof of Humanity (Humanity Protocol hand scan
 * OR Gitcoin Human Passport) is required to remain eligible for Prize Pool payouts.
 */
export const HUMAN_VERIFICATION_COMMENT_THRESHOLD = 100;

export type HumanVerificationProvider = "humanity" | "gitcoin" | "worldid" | "both" | null;

export interface HumanVerificationStatus {
  threshold: number;
  commentCount: number;
  remainingFreeComments: number;
  required: boolean;
  verified: boolean;
  eligibleForPrizePools: boolean;
  provider: HumanVerificationProvider;
  humanityVerified: boolean;
  humanityVerifiedAt: string | null;
  humanityExpiresAt: string | null;
  humanityConfigured: boolean;
  gitcoinVerified: boolean;
  gitcoinScore: number | null;
  gitcoinVerifiedAt: string | null;
  gitcoinExpiresAt: string | null;
  gitcoinConfigured: boolean;
  gitcoinThreshold: number;
  worldIdVerified?: boolean;
}

export function hasActiveWorldIdVerification(
  user?: {
    worldIdNullifier?: string | null;
  } | null
): boolean {
  return Boolean(
    typeof user?.worldIdNullifier === "string" &&
      user.worldIdNullifier.trim().length > 0
  );
}

export function hasAnyHumanVerification(
  user?: {
    humanityVerified?: boolean | null;
    humanityExpiresAt?: Date | string | null;
    gitcoinVerified?: boolean | null;
    gitcoinExpiresAt?: Date | string | null;
    worldIdNullifier?: string | null;
  } | null
): boolean {
  return (
    hasActiveHumanityVerification(user) ||
    hasActiveGitcoinVerification(user) ||
    hasActiveWorldIdVerification(user)
  );
}

/**
 * Computes the effective humanity tier so expired Humanity Protocol or Gitcoin Passport
 * credentials do NOT permanently keep a user at Tier 3 unless World ID or another
 * active PoH credential remains valid (M-V4-14).
 */
export function computeEffectiveHumanityTier(
  user?: {
    humanityTier?: number | null;
    humanityVerified?: boolean | null;
    humanityExpiresAt?: Date | string | null;
    gitcoinVerified?: boolean | null;
    gitcoinExpiresAt?: Date | string | null;
    worldIdNullifier?: string | null;
  } | null
): number {
  if (!user) return 0;
  const rawTier =
    typeof user.humanityTier === "number" && Number.isFinite(user.humanityTier)
      ? Math.max(0, Math.trunc(user.humanityTier))
      : 0;
  if (hasAnyHumanVerification(user)) {
    return Math.max(rawTier, HUMANITY_TIER_VERIFIED_HUMAN);
  }
  if (rawTier >= HUMANITY_TIER_VERIFIED_HUMAN) {
    return HUMANITY_TIER_PRIVY_AUTH;
  }
  return rawTier;
}

function isPohEnforcementActive(): boolean {
  const enforceWhenUnconfigured =
    (process.env.HUMANITY_ENFORCE_WHEN_UNCONFIGURED || "")
      .trim()
      .toLowerCase() === "true";
  return (
    isHumanityConfigured() ||
    isGitcoinPassportConfigured() ||
    enforceWhenUnconfigured
  );
}

export async function getHumanVerificationStatus(
  userId: string
): Promise<HumanVerificationStatus> {
  const [user, commentCount] = await Promise.all([
    prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        walletAddress: true,
        ethWalletAddress: true,
        humanityVerified: true,
        humanityVerifiedAt: true,
        humanityExpiresAt: true,
        gitcoinVerified: true,
        gitcoinScore: true,
        gitcoinVerifiedAt: true,
        gitcoinExpiresAt: true,
        worldIdNullifier: true,
      },
    }),
    prisma.comment.count({ where: { userId } }),
  ]);

  const userWallets = [user?.walletAddress, user?.ethWalletAddress].filter(
    (w): w is string => Boolean(w && w.trim())
  );

  const protocolCommentCount = await prisma.protocolComment.count({
    where:
      userWallets.length > 0
        ? {
            OR: [
              { userId },
              { userId: null, authorWallet: { in: userWallets } },
            ],
          }
        : { userId },
  });

  const totalComments = commentCount + protocolCommentCount;
  const humanityVerified = hasActiveHumanityVerification(user);
  const gitcoinVerified = hasActiveGitcoinVerification(user);
  const worldIdVerified = hasActiveWorldIdVerification(user);
  const verified = humanityVerified || gitcoinVerified || worldIdVerified;
  const humanityConfigured = isHumanityConfigured();
  const gitcoinCfg = getGitcoinPassportConfig();
  const gitcoinConfigured = gitcoinCfg.configured;
  const enforcementActive = isPohEnforcementActive();
  const reachedThreshold = totalComments >= HUMAN_VERIFICATION_COMMENT_THRESHOLD;

  const provider: HumanVerificationProvider =
    humanityVerified && gitcoinVerified
      ? "both"
      : humanityVerified
        ? "humanity"
        : gitcoinVerified
          ? "gitcoin"
          : worldIdVerified
            ? "worldid"
            : null;

  return {
    threshold: HUMAN_VERIFICATION_COMMENT_THRESHOLD,
    commentCount: totalComments,
    remainingFreeComments: Math.max(
      0,
      HUMAN_VERIFICATION_COMMENT_THRESHOLD - totalComments
    ),
    required: enforcementActive && !verified && reachedThreshold,
    verified,
    eligibleForPrizePools: !enforcementActive || verified || !reachedThreshold,
    provider,
    humanityVerified,
    humanityVerifiedAt: user?.humanityVerifiedAt
      ? user.humanityVerifiedAt.toISOString()
      : null,
    humanityExpiresAt: user?.humanityExpiresAt
      ? user.humanityExpiresAt.toISOString()
      : null,
    humanityConfigured,
    gitcoinVerified,
    gitcoinScore:
      typeof user?.gitcoinScore === "number" ? user.gitcoinScore : null,
    gitcoinVerifiedAt: user?.gitcoinVerifiedAt
      ? user.gitcoinVerifiedAt.toISOString()
      : null,
    gitcoinExpiresAt: user?.gitcoinExpiresAt
      ? user.gitcoinExpiresAt.toISOString()
      : null,
    gitcoinConfigured,
    gitcoinThreshold: gitcoinCfg.minScore,
    worldIdVerified,
  };
}

/**
 * Batched Prize Pool payout eligibility filter.
 * Users with < 100 total comments remain eligible automatically.
 * Users with >= 100 total comments must have active Humanity Protocol hand scan
 * OR Gitcoin Human Passport verification to remain eligible for Prize Pool payouts.
 */
export async function filterPrizePoolEligibleUserIds(
  userIds: string[]
): Promise<Set<string>> {
  const uniqueIds = Array.from(new Set(userIds.filter(Boolean)));
  if (uniqueIds.length === 0) return new Set();

  if (!isPohEnforcementActive()) {
    return new Set(uniqueIds);
  }

  const [users, commentCounts, protoCountsByUser] = await Promise.all([
    prisma.user.findMany({
      where: { id: { in: uniqueIds } },
      select: {
        id: true,
        walletAddress: true,
        ethWalletAddress: true,
        humanityVerified: true,
        humanityExpiresAt: true,
        gitcoinVerified: true,
        gitcoinExpiresAt: true,
        worldIdNullifier: true,
      },
    }),
    prisma.comment.groupBy({
      by: ["userId"],
      where: { userId: { in: uniqueIds } },
      _count: { _all: true },
    }),
    prisma.protocolComment.groupBy({
      by: ["userId"],
      where: { userId: { in: uniqueIds } },
      _count: { _all: true },
    }),
  ]);

  const commentMap = new Map(commentCounts.map((r) => [r.userId, r._count._all]));
  const protoUserMap = new Map<string, number>();
  for (const r of protoCountsByUser) {
    if (r.userId) protoUserMap.set(r.userId, r._count._all);
  }

  // Also count unlinked protocol comments (`userId: null`) authored by the user's wallet
  // so accounts cannot bypass the 100-comment cap via extension comments with null userId.
  const unverifiedWithWallets = users.filter(
    (u) => !hasAnyHumanVerification(u) && (u.walletAddress || u.ethWalletAddress)
  );
  const walletToUserId = new Map<string, string>();
  for (const u of unverifiedWithWallets) {
    if (u.walletAddress) walletToUserId.set(u.walletAddress, u.id);
    if (u.ethWalletAddress) walletToUserId.set(u.ethWalletAddress, u.id);
  }

  const unlinkedProtoByUser = new Map<string, number>();
  if (walletToUserId.size > 0) {
    const unlinkedCounts = await prisma.protocolComment.groupBy({
      by: ["authorWallet"],
      where: {
        userId: null,
        authorWallet: { in: Array.from(walletToUserId.keys()) },
      },
      _count: { _all: true },
    });
    for (const row of unlinkedCounts) {
      const uid = walletToUserId.get(row.authorWallet);
      if (uid) {
        unlinkedProtoByUser.set(
          uid,
          (unlinkedProtoByUser.get(uid) ?? 0) + row._count._all
        );
      }
    }
  }

  const eligible = new Set<string>();
  for (const u of users) {
    if (hasAnyHumanVerification(u)) {
      eligible.add(u.id);
      continue;
    }
    const totalComments =
      (commentMap.get(u.id) ?? 0) +
      (protoUserMap.get(u.id) ?? 0) +
      (unlinkedProtoByUser.get(u.id) ?? 0);
    if (totalComments < HUMAN_VERIFICATION_COMMENT_THRESHOLD) {
      eligible.add(u.id);
    }
  }

  return eligible;
}
