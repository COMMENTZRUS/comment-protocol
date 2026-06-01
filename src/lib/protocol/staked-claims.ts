import { prisma } from "@/lib/prisma";

export const MIN_STAKE_REPUTATION = 10;
export const MAX_STAKE_REPUTATION = 500;

export async function createStakedClaim(input: {
  commentId: string;
  stakerWallet: string;
  userId: string;
  stakeReputation: number;
}) {
  if (input.stakeReputation < MIN_STAKE_REPUTATION || input.stakeReputation > MAX_STAKE_REPUTATION) {
    throw new Error(`Stake must be ${MIN_STAKE_REPUTATION}–${MAX_STAKE_REPUTATION} reputation`);
  }

  const user = await prisma.user.findUnique({
    where: { id: input.userId },
    select: { protocolReputationScore: true, walletAddress: true },
  });
  if (!user) throw new Error("User not found");
  if (user.walletAddress && user.walletAddress !== input.stakerWallet) {
    throw new Error("Wallet mismatch");
  }
  if (user.protocolReputationScore < input.stakeReputation) {
    throw new Error("Insufficient reputation to stake");
  }

  const comment = await prisma.protocolComment.findUnique({
    where: { id: input.commentId },
    select: { id: true, authorWallet: true },
  });
  if (!comment) throw new Error("Comment not found");
  if (comment.authorWallet !== input.stakerWallet) {
    throw new Error("Can only stake on your own comments");
  }

  const existing = await prisma.protocolStakedClaim.findFirst({
    where: { commentId: input.commentId, status: "active" },
  });
  if (existing) throw new Error("Comment already has an active stake");

  return prisma.protocolStakedClaim.create({
    data: {
      commentId: input.commentId,
      stakerWallet: input.stakerWallet,
      userId: input.userId,
      stakeReputation: input.stakeReputation,
      status: "active",
    },
  });
}

export async function slashStakedClaim(claimId: string) {
  const claim = await prisma.protocolStakedClaim.findUnique({ where: { id: claimId } });
  if (!claim || claim.status !== "active") throw new Error("Active stake not found");
  if (!claim.userId) throw new Error("Stake has no linked user");

  const user = await prisma.user.findUnique({
    where: { id: claim.userId },
    select: { protocolReputationScore: true },
  });
  if (!user) throw new Error("User not found");

  const newScore = Math.max(0, user.protocolReputationScore - claim.stakeReputation);

  await prisma.$transaction([
    prisma.protocolStakedClaim.update({
      where: { id: claimId },
      data: { status: "slashed", slashedAt: new Date() },
    }),
    prisma.user.update({
      where: { id: claim.userId },
      data: { protocolReputationScore: newScore },
    }),
  ]);

  return prisma.protocolStakedClaim.findUnique({ where: { id: claimId } });
}

export async function getStakesForComment(commentId: string) {
  return prisma.protocolStakedClaim.findMany({
    where: { commentId },
    orderBy: { createdAt: "desc" },
  });
}
