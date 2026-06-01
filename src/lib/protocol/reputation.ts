import { prisma } from "@/lib/prisma";

/** Bump global protocol reputation after a signed comment is indexed. */
export async function bumpReputationOnComment(
  userId: string | null | undefined,
  categoryTag: string | null,
): Promise<void> {
  if (!userId) return;
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { categoryReputation: true },
  });
  if (!user) return;

  const categories =
    user.categoryReputation && typeof user.categoryReputation === "object"
      ? { ...(user.categoryReputation as Record<string, number>) }
      : {};

  if (categoryTag) {
    categories[categoryTag] = (categories[categoryTag] ?? 0) + 1;
  }

  await prisma.user.update({
    where: { id: userId },
    data: {
      protocolReputationScore: { increment: 1 },
      categoryReputation: categories,
    },
  });
}

/** Minimum humanity tier for any Privy-authenticated user. */
export const HUMANITY_TIER_PRIVY_AUTH = 1;

export { HUMANITY_TIER_WORLD_ID } from "./humanity";

export async function ensureHumanityTierForAuthedUser(userId: string): Promise<void> {
  await prisma.user.updateMany({
    where: { id: userId, humanityTier: { lt: HUMANITY_TIER_PRIVY_AUTH } },
    data: { humanityTier: HUMANITY_TIER_PRIVY_AUTH },
  });
}

export type ReputationPassport = {
  wallet: string;
  protocolReputationScore: number;
  humanityTier: number;
  categoryReputation: Record<string, number>;
  commentCount: number;
  appsUsed: string[];
};

export async function getReputationPassport(wallet: string): Promise<ReputationPassport | null> {
  const user = await prisma.user.findFirst({
    where: { walletAddress: wallet },
    select: {
      protocolReputationScore: true,
      humanityTier: true,
      categoryReputation: true,
    },
  });

  const comments = await prisma.protocolComment.findMany({
    where: { authorWallet: wallet, hidden: false },
    select: { appId: true },
  });

  if (!user && comments.length === 0) return null;

  const appsUsed = [...new Set(comments.map((c) => c.appId))];
  const categoryReputation =
    user?.categoryReputation && typeof user.categoryReputation === "object"
      ? (user.categoryReputation as Record<string, number>)
      : {};

  return {
    wallet,
    protocolReputationScore: user?.protocolReputationScore ?? 0,
    humanityTier: user?.humanityTier ?? 0,
    categoryReputation,
    commentCount: comments.length,
    appsUsed,
  };
}
