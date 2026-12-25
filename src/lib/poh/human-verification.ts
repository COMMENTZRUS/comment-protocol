import { prisma } from "@/lib/prisma";
import { EXCLUDE_HEADLINE_MIRROR_WHERE } from "@/lib/protocol/category";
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

export type HumanVerificationProvider = "humanity" | "gitcoin" | "both" | null;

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
}

export function hasAnyHumanVerification(
  user?: {
    humanityVerified?: boolean | null;
    humanityExpiresAt?: Date | string | null;
    gitcoinVerified?: boolean | null;
    gitcoinExpiresAt?: Date | string | null;
  } | null
): boolean {
  return (
    hasActiveHumanityVerification(user) || hasActiveGitcoinVerification(user)
  );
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
            ...EXCLUDE_HEADLINE_MIRROR_WHERE,
            OR: [
              { userId },
              { userId: null, authorWallet: { in: userWallets } },
            ],
          }
        : { userId, ...EXCLUDE_HEADLINE_MIRROR_WHERE },
  });

  const totalComments = commentCount + protocolCommentCount;
  const humanityVerified = hasActiveHumanityVerification(user);
  const gitcoinVerified = hasActiveGitcoinVerification(user);
  const verified = humanityVerified || gitcoinVerified;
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
      },
    }),
    prisma.comment.groupBy({
      by: ["userId"],
      where: { userId: { in: uniqueIds } },
      _count: { _all: true },
    }),
    prisma.protocolComment.groupBy({
      by: ["userId"],
      where: { userId: { in: uniqueIds }, ...EXCLUDE_HEADLINE_MIRROR_WHERE },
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
        ...EXCLUDE_HEADLINE_MIRROR_WHERE,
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
