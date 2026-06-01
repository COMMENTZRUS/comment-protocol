import { prisma } from "@/lib/prisma";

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

  const categories =
    user.categoryReputation && typeof user.categoryReputation === "object"
      ? { ...(user.categoryReputation as Record<string, number>) }
      : {};

  if (categoryTag) {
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
  agentReputationScore: number;
  verifiedHuman: boolean;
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
    where: { walletAddress: wallet },
    select: {
      protocolReputationScore: true,
      agentReputationScore: true,
      humanityTier: true,
      categoryReputation: true,
      onChainProfilePda: true,
    },
  });

  const comments = await prisma.protocolComment.findMany({
    where: { authorWallet: wallet, hidden: false },
    select: { appId: true, id: true },
  });

  if (!user && comments.length === 0) return null;

  const commentIds = comments.map((c) => c.id);
  const appsUsed = [...new Set(comments.map((c) => c.appId))];
  const categoryReputation =
    user?.categoryReputation && typeof user.categoryReputation === "object"
      ? (user.categoryReputation as Record<string, number>)
      : {};

  const [tips, helpfulNotes, reportsUpheld] = await Promise.all([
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
  ]);

  let totalSol = BigInt(0);
  for (const t of tips) {
    if (t.amountLamports) totalSol += t.amountLamports;
  }

  const humanityTier = user?.humanityTier ?? 0;

  return {
    wallet,
    protocolReputationScore: user?.protocolReputationScore ?? 0,
    agentReputationScore: user?.agentReputationScore ?? 0,
    humanityTier,
    verifiedHuman: humanityTier >= 1,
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
