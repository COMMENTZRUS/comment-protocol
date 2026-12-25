import {
  computeUserBadges,
  microUsdcToUsdc,
  toEarnedEmojiBadges,
  type EarnedEmojiBadge,
  type UserBadgesResponse,
} from "@/lib/badges";
import { hasActiveGitcoinVerification } from "@/lib/poh/gitcoin-passport";
import { hasActiveHumanityVerification } from "@/lib/poh/humanity-protocol";
import { prisma } from "@/lib/prisma";
import { canonicalizeCategoryTag, isAllowedCategoryTag } from "./category";
import { HUMANITY_TIER_VERIFIED_HUMAN } from "./humanity";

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

/** Bump global protocol reputation after a signed comment is indexed. */
export async function bumpReputationOnComment(
  userId: string | null | undefined,
  categoryTag: string | null,
  opts?: { commentKind?: string },
): Promise<void> {
  if (!userId) return;
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { categoryReputation: true },
  });
  if (!user) return;

  const categories = sanitizeCategoryReputation(user.categoryReputation);

  if (isAllowedCategoryTag(categoryTag)) {
    categories[categoryTag] = (categories[categoryTag] ?? 0) + 1;
  }

  const isAgent = opts?.commentKind === "agent";

  await prisma.user.update({
    where: { id: userId },
    data: isAgent
      ? { agentReputationScore: { increment: 1 }, categoryReputation: categories }
      : {
          protocolReputationScore: { increment: 1 },
          categoryReputation: categories,
        },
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
  username: string | null;
  protocolReputationScore: number;
  reputationUsdc: number;
  humanityTier: number;
  agentReputationScore: number;
  verifiedHuman: boolean;
  humanityVerified: boolean;
  humanityVerifiedAt: string | null;
  gitcoinVerified: boolean;
  gitcoinScore: number | null;
  gitcoinVerifiedAt: string | null;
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

export async function getReputationPassport(wallet: string): Promise<ReputationPassport | null> {
  const user = await prisma.user.findFirst({
    where: {
      OR: [
        { walletAddress: wallet },
        { ethWalletAddress: { equals: wallet, mode: "insensitive" } },
      ],
    },
    select: {
      id: true,
      username: true,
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

  const comments = await prisma.protocolComment.findMany({
    where: { authorWallet: wallet, hidden: false },
    select: { appId: true, id: true },
  });

  if (!user && comments.length === 0) return null;

  const commentIds = comments.map((c) => c.id);
  const appsUsed = [...new Set(comments.map((c) => c.appId))];
  const categoryReputation = sanitizeCategoryReputation(user?.categoryReputation);

  const [tips, helpfulNotes, reportsUpheld, badgeCatalog] = await Promise.all([
    prisma.protocolCommentTip.findMany({
      where: { toWallet: wallet },
      select: { amountLamports: true },
    }),
    commentIds.length
      ? prisma.protocolCommunityNote.count({
          where: {
            status: "helpful",
            comment: { authorWallet: wallet },
          },
        })
      : Promise.resolve(0),
    commentIds.length
      ? prisma.protocolReport.count({
          where: {
            status: "upheld",
            commentId: { in: commentIds },
          },
        })
      : Promise.resolve(0),
    user ? computeUserBadges(user.id, { includePrivy: true }) : Promise.resolve(null),
  ]);

  let totalSol = BigInt(0);
  for (const t of tips) {
    if (t.amountLamports) totalSol += t.amountLamports;
  }

  const humanityVerified = hasActiveHumanityVerification(user);
  const gitcoinVerified = hasActiveGitcoinVerification(user);
  const rawTier = user?.humanityTier ?? 0;
  const humanityTier =
    humanityVerified || gitcoinVerified
      ? Math.max(rawTier, HUMANITY_TIER_VERIFIED_HUMAN)
      : rawTier;
  const verifiedHuman =
    humanityVerified ||
    gitcoinVerified ||
    humanityTier >= HUMANITY_TIER_VERIFIED_HUMAN;
  const badges = badgeCatalog ? toEarnedEmojiBadges(badgeCatalog.badges) : [];

  return {
    wallet,
    username: user?.username ?? null,
    protocolReputationScore: user?.protocolReputationScore ?? 0,
    reputationUsdc: microUsdcToUsdc(user?.reputationMicroUsdc),
    agentReputationScore: user?.agentReputationScore ?? 0,
    humanityTier,
    verifiedHuman,
    humanityVerified,
    humanityVerifiedAt: user?.humanityVerifiedAt
      ? user.humanityVerifiedAt.toISOString()
      : null,
    gitcoinVerified,
    gitcoinScore:
      typeof user?.gitcoinScore === "number" ? user.gitcoinScore : null,
    gitcoinVerifiedAt: user?.gitcoinVerifiedAt
      ? user.gitcoinVerifiedAt.toISOString()
      : null,
    og69Verified: Boolean(user?.og69Verified),
    streakDays: badgeCatalog?.streakDays ?? 0,
    badges,
    badgeCatalog,
    categoryReputation,
    commentCount: comments.length,
    appsUsed,
    tipsReceived: tips.length,
    totalTipsSolLamports: totalSol.toString(),
    helpfulNotesAccepted: helpfulNotes,
    reportsUpheld,
    onChainProfileExists: Boolean(user?.onChainProfilePda),
  };
}
