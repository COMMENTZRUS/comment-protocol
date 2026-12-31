import { createHash, timingSafeEqual } from "node:crypto";
import {
  computeUserBadges,
  microUsdcToUsdc,
  toEarnedEmojiBadges,
  type EarnedEmojiBadge,
  type UserBadgesResponse,
} from "@/lib/badges";
import { getCronSecrets } from "@/lib/cron-auth";
import { hasActiveGitcoinVerification } from "@/lib/poh/gitcoin-passport";
import { hasActiveHumanityVerification } from "@/lib/poh/humanity-protocol";
import { prisma } from "@/lib/prisma";
import { canonicalizeCategoryTag, isAllowedCategoryTag } from "./category";
import { HUMANITY_TIER_VERIFIED_HUMAN, HUMANITY_TIER_WALLET_AGED } from "./humanity";
import { OG69_REPUTATION_BOOST_MICRO_USDC } from "./reputation-leaf";

const MIN_L2_SYNC_SECRET_LENGTH = 24;

function sha256Digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/**
 * Verifies a server-to-server L2 sync Bearer token (`L2_RANKING_SYNC_SECRET` /
 * `L2_SYNC_SECRET`, falling back to `PROTOCOL_ADMIN_SECRET` / cron secrets only when
 * no dedicated L2 secret is configured) using constant-time SHA-256 comparison.
 */
export function verifyL2SyncBearer(authorization: string | null): boolean {
  const dedicatedSecrets = [
    process.env.L2_RANKING_SYNC_SECRET?.trim(),
    process.env.L2_SYNC_SECRET?.trim(),
    process.env.TOPNEWS_L2_SYNC_SECRET?.trim(),
  ].filter((s): s is string => Boolean(s && s.length >= MIN_L2_SYNC_SECRET_LENGTH));

  const acceptedSecrets =
    dedicatedSecrets.length > 0
      ? dedicatedSecrets
      : [process.env.PROTOCOL_ADMIN_SECRET?.trim(), ...getCronSecrets()].filter(
          (s): s is string => Boolean(s && s.length >= MIN_L2_SYNC_SECRET_LENGTH),
        );

  if (acceptedSecrets.length === 0 || !authorization) return false;
  const match = authorization.match(/^Bearer\s+(.+)$/i);
  const token = match?.[1]?.trim();
  if (!token) return false;

  const presented = sha256Digest(token);
  let matched = false;
  for (const secret of acceptedSecrets) {
    if (timingSafeEqual(presented, sha256Digest(secret))) {
      matched = true;
    }
  }
  return matched;
}

function sanitizeCategoryReputation(raw: unknown): Record<string, number> {
  const out: Record<string, number> = Object.create(null);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value !== "number" || !Number.isFinite(value)) continue;
    // Preserve & migrate legacy keys (e.g. "Degen" -> "degen", "DePIN" -> "Podcasts")
    const canonical = isAllowedCategoryTag(key) ? key : canonicalizeCategoryTag(key);
    if (canonical) {
      out[canonical] = (out[canonical] ?? 0) + value;
    }
  }
  return { ...out };
}

/**
 * Atomically bumps global protocol reputation & `categoryReputation` inside a
 * per-user advisory-locked transaction so concurrent comments never lose updates (L-V4-11).
 */
export async function bumpReputationOnComment(
  userId: string | null | undefined,
  categoryTag: string | null,
  opts?: { commentKind?: string },
): Promise<void> {
  if (!userId) return;
  const isAgent = opts?.commentKind === "agent";

  await prisma.$transaction(async (tx) => {
    if (typeof tx.$executeRaw === "function") {
      const lockKey = `rep-bump:${userId}`;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`;
    }
    const user = await tx.user.findUnique({
      where: { id: userId },
      select: { categoryReputation: true },
    });
    if (!user) return;

    const categories = sanitizeCategoryReputation(user.categoryReputation);

    if (isAllowedCategoryTag(categoryTag)) {
      categories[categoryTag] = (categories[categoryTag] ?? 0) + 1;
    }

    await tx.user.update({
      where: { id: userId },
      data: isAgent
        ? { agentReputationScore: { increment: 1 }, categoryReputation: categories }
        : {
            protocolReputationScore: { increment: 1 },
            categoryReputation: categories,
          },
    });
  });
}

/** Minimum humanity tier for any Privy-authenticated user. */
export const HUMANITY_TIER_PRIVY_AUTH = 1;

export { HUMANITY_TIER_VERIFIED_HUMAN, HUMANITY_TIER_WORLD_ID } from "./humanity";

export async function ensureHumanityTierForAuthedUser(userId: string): Promise<void> {
  await prisma.user.updateMany({
    where: { id: userId, humanityTier: { lt: HUMANITY_TIER_PRIVY_AUTH } },
    data: { humanityTier: HUMANITY_TIER_PRIVY_AUTH },
  });
}

export type ReputationPassport = {
  wallet: string;
  userId: string | null;
  ownerId: string | null;
  username: string | null;
  ethWalletAddress: string | null;
  gitcoinPassportAddress: string | null;
  humanityAppScopedUserId: string | null;
  protocolReputationScore: number;
  reputationUsdc: number;
  humanityTier: number;
  agentReputationScore: number;
  verifiedHuman: boolean;
  humanityVerified: boolean;
  humanityVerifiedAt: string | null;
  humanityExpiresAt: string | null;
  gitcoinVerified: boolean;
  gitcoinScore: number | null;
  gitcoinVerifiedAt: string | null;
  gitcoinExpiresAt: string | null;
  og69Verified: boolean;
  streakDays: number;
  badges: EarnedEmojiBadge[];
  badgeCatalog: UserBadgesResponse | null;
  categoryReputation: Record<string, number>;
  commentCount: number;
  appsUsed: string[];
  tipsReceived: number;
  totalTipsSolLamports: string;
  helpfulNotesAccepted: number;
  reportsUpheld: number;
  onChainProfileExists: boolean;
};

export type PublicReputationPassport = Omit<
  ReputationPassport,
  | "userId"
  | "ownerId"
  | "ethWalletAddress"
  | "gitcoinPassportAddress"
  | "humanityAppScopedUserId"
  | "badgeCatalog"
> & {
  badgeCatalog: (Omit<UserBadgesResponse, "twitterUsername">) | null;
};

/**
 * Strips internal user IDs and cross-platform Sybil/identity fields (`userId`, `ownerId`,
 * `humanityAppScopedUserId`, `gitcoinPassportAddress`, `ethWalletAddress`, `twitterUsername`)
 * from unauthenticated public `/api/v1/reputation/[wallet]` responses (M-V4-17).
 */
export function sanitizePublicReputationPassport(
  passport: ReputationPassport,
): PublicReputationPassport {
  const {
    userId: _userId,
    ownerId: _ownerId,
    ethWalletAddress: _ethWalletAddress,
    gitcoinPassportAddress: _gitcoinPassportAddress,
    humanityAppScopedUserId: _humanityAppScopedUserId,
    badgeCatalog,
    ...rest
  } = passport;
  void _userId;
  void _ownerId;
  void _ethWalletAddress;
  void _gitcoinPassportAddress;
  void _humanityAppScopedUserId;

  let publicBadgeCatalog: Omit<UserBadgesResponse, "twitterUsername"> | null = null;
  if (badgeCatalog) {
    const { twitterUsername: _twitterUsername, ...safeCatalog } = badgeCatalog;
    void _twitterUsername;
    publicBadgeCatalog = safeCatalog;
  }

  return {
    ...rest,
    badgeCatalog: publicBadgeCatalog,
  };
}

export async function getReputationPassport(
  wallet: string,
  opts?: { includePrivy?: boolean },
): Promise<ReputationPassport | null> {
  const normalizedLower = wallet.toLowerCase();
  const user = await prisma.user.findFirst({
    where: {
      OR: [
        { walletAddress: wallet },
        // M-V4-37: Exact lowercase equality on indexed `ethWalletAddress`
        { ethWalletAddress: normalizedLower },
      ],
    },
    select: {
      id: true,
      username: true,
      walletAddress: true,
      ethWalletAddress: true,
      worldIdNullifier: true,
      gitcoinPassportAddress: true,
      humanityAppScopedUserId: true,
      reputationMicroUsdc: true,
      protocolReputationScore: true,
      agentReputationScore: true,
      humanityTier: true,
      categoryReputation: true,
      onChainProfilePda: true,
      humanityVerified: true,
      humanityVerifiedAt: true,
      humanityExpiresAt: true,
      gitcoinVerified: true,
      gitcoinScore: true,
      gitcoinVerifiedAt: true,
      gitcoinExpiresAt: true,
      og69Verified: true,
    },
  });

  // M-14: Count both userId-linked comments (including delegated-session & EVM queries)
  // AND unlinked (`userId: null`) comments authored directly by `wallet`.
  const commentWhere = user
    ? {
        hidden: false,
        OR: [
          { userId: user.id },
          { userId: null, authorWallet: wallet },
          ...(user.walletAddress && user.walletAddress !== wallet
            ? [{ userId: null, authorWallet: user.walletAddress }]
            : []),
        ],
      }
    : { authorWallet: wallet, hidden: false };

  // H-V4-30: Use Prisma count/groupBy/aggregate instead of unbounded `findMany` + `IN (...)`
  const [commentCount, appGroups] = await Promise.all([
    prisma.protocolComment.count({ where: commentWhere }),
    prisma.protocolComment.groupBy({
      by: ["appId"],
      where: commentWhere,
    }),
  ]);

  if (!user && commentCount === 0) return null;

  const appsUsed = appGroups.map((g) => g.appId);
  const categoryReputation = sanitizeCategoryReputation(user?.categoryReputation);
  const tipWallets = Array.from(
    new Set([wallet, user?.walletAddress].filter((w): w is string => Boolean(w && w.trim()))),
  );

  const [tipAgg, helpfulNotes, reportsUpheld, badgeCatalog] = await Promise.all([
    prisma.protocolCommentTip.aggregate({
      where: tipWallets.length > 1 ? { toWallet: { in: tipWallets } } : { toWallet: wallet },
      _count: { _all: true },
      _sum: { amountLamports: true },
    }),
    commentCount > 0
      ? prisma.protocolCommunityNote.count({
          where: {
            status: "helpful",
            comment: commentWhere,
          },
        })
      : Promise.resolve(0),
    commentCount > 0
      ? prisma.protocolReport.count({
          where: {
            status: "upheld",
            comment: commentWhere,
          },
        })
      : Promise.resolve(0),
    user
      ? computeUserBadges(user.id, { includePrivy: opts?.includePrivy ?? false })
      : Promise.resolve(null),
  ]);

  const totalSol = tipAgg._sum.amountLamports ?? BigInt(0);
  const tipsReceived = tipAgg._count._all;

  // M-V4-14: Include `worldIdNullifier` and downgrade expired Humanity/Gitcoin Tier 3
  const humanityVerified = hasActiveHumanityVerification(user);
  const gitcoinVerified = hasActiveGitcoinVerification(user);
  const worldIdVerified = Boolean(user?.worldIdNullifier);
  const hasActiveTier3PoH = humanityVerified || gitcoinVerified || worldIdVerified;

  const rawTier = user?.humanityTier ?? 0;
  const humanityTier = hasActiveTier3PoH
    ? Math.max(rawTier, HUMANITY_TIER_VERIFIED_HUMAN)
    : Math.min(rawTier, HUMANITY_TIER_WALLET_AGED);
  const verifiedHuman = hasActiveTier3PoH;

  const badges = badgeCatalog ? toEarnedEmojiBadges(badgeCatalog.badges) : [];
  const og69Verified = Boolean(user?.og69Verified);
  // M-14: Apply OG69 $100k reputation boost consistently with `reputation-snapshot.ts` & TopNews.
  const effectiveReputationMicro =
    (user?.reputationMicroUsdc ?? BigInt(0)) +
    (og69Verified ? OG69_REPUTATION_BOOST_MICRO_USDC : BigInt(0));

  return {
    wallet,
    userId: user?.id ?? null,
    ownerId: user?.id ?? null,
    username: user?.username ?? null,
    ethWalletAddress: user?.ethWalletAddress ?? null,
    gitcoinPassportAddress: user?.gitcoinPassportAddress ?? null,
    humanityAppScopedUserId: user?.humanityAppScopedUserId ?? null,
    protocolReputationScore: user?.protocolReputationScore ?? 0,
    reputationUsdc: microUsdcToUsdc(effectiveReputationMicro),
    agentReputationScore: user?.agentReputationScore ?? 0,
    humanityTier,
    verifiedHuman,
    humanityVerified,
    humanityVerifiedAt: user?.humanityVerifiedAt
      ? user.humanityVerifiedAt.toISOString()
      : null,
    humanityExpiresAt: user?.humanityExpiresAt
      ? user.humanityExpiresAt.toISOString()
      : null,
    gitcoinVerified,
    gitcoinScore:
      typeof user?.gitcoinScore === "number" ? user.gitcoinScore : null,
    gitcoinVerifiedAt: user?.gitcoinVerifiedAt
      ? user.gitcoinVerifiedAt.toISOString()
      : null,
    gitcoinExpiresAt: user?.gitcoinExpiresAt
      ? user.gitcoinExpiresAt.toISOString()
      : null,
    og69Verified,
    streakDays: badgeCatalog?.streakDays ?? 0,
    badges,
    badgeCatalog,
    categoryReputation,
    commentCount: Math.max(commentCount, badgeCatalog?.totalComments ?? 0),
    appsUsed,
    tipsReceived,
    totalTipsSolLamports: totalSol.toString(),
    helpfulNotesAccepted: helpfulNotes,
    reportsUpheld,
    onChainProfileExists: Boolean(user?.onChainProfilePda),
  };
}
