import { prisma } from "@/lib/prisma";

export const MIN_STAKE_REPUTATION = 10;
export const MAX_STAKE_REPUTATION = 500;

export class StakeError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = "StakeError";
    this.status = status;
  }
}

export async function createStakedClaim(input: {
  commentId: string;
  stakerWallet: string;
  userId: string;
  stakeReputation: number;
}) {
  if (
    !Number.isInteger(input.stakeReputation) ||
    input.stakeReputation < MIN_STAKE_REPUTATION ||
    input.stakeReputation > MAX_STAKE_REPUTATION
  ) {
    throw new StakeError(
      `Stake must be an integer between ${MIN_STAKE_REPUTATION} and ${MAX_STAKE_REPUTATION} reputation`,
      400,
    );
  }

  try {
    return await prisma.$transaction(async (tx) => {
      // H-V4-31: Serialize per-user staking & slashing via transaction-scoped advisory lock
      // so concurrent requests cannot over-stake beyond available reputation.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`stake:${input.userId}`}))`;

      const user = await tx.user.findUnique({
        where: { id: input.userId },
        select: { protocolReputationScore: true, walletAddress: true },
      });
      if (!user) throw new StakeError("User not found", 404);
      if (!user.walletAddress || user.walletAddress !== input.stakerWallet) {
        throw new StakeError("Wallet mismatch", 403);
      }

      const comment = await tx.protocolComment.findUnique({
        where: { id: input.commentId },
        select: { id: true, authorWallet: true, hidden: true },
      });
      if (!comment || comment.hidden) throw new StakeError("Comment not found", 404);
      if (comment.authorWallet !== input.stakerWallet) {
        throw new StakeError("Can only stake on your own comments", 403);
      }

      const activeAgg = await tx.protocolStakedClaim.aggregate({
        where: { userId: input.userId, status: "active" },
        _sum: { stakeReputation: true },
      });
      const activeSum = activeAgg._sum.stakeReputation ?? 0;
      if (activeSum + input.stakeReputation > user.protocolReputationScore) {
        throw new StakeError("Insufficient available reputation to stake", 400);
      }

      const existing = await tx.protocolStakedClaim.findFirst({
        where: { commentId: input.commentId, status: "active" },
        select: { id: true },
      });
      if (existing) {
        throw new StakeError("Comment already has an active stake", 409);
      }

      return tx.protocolStakedClaim.create({
        data: {
          commentId: input.commentId,
          stakerWallet: input.stakerWallet,
          userId: input.userId,
          stakeReputation: input.stakeReputation,
          status: "active",
        },
        select: {
          id: true,
          commentId: true,
          stakerWallet: true,
          stakeReputation: true,
          status: true,
          slashedAt: true,
          createdAt: true,
        },
      });
    });
  } catch (err) {
    if (err instanceof StakeError) throw err;
    if ((err as { code?: string })?.code === "P2002") {
      throw new StakeError("Comment already has an active stake", 409);
    }
    throw err;
  }
}

export async function slashStakedClaim(claimId: string) {
  return prisma.$transaction(async (tx) => {
    const claim = await tx.protocolStakedClaim.findUnique({
      where: { id: claimId },
      select: { id: true, userId: true, stakeReputation: true, status: true },
    });
    if (!claim || claim.status !== "active") {
      throw new StakeError("Active stake not found", 404);
    }
    if (!claim.userId) {
      throw new StakeError("Stake has no linked user", 400);
    }

    // H-V4-31: Serialize slashing with concurrent stake creation for this user.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`stake:${claim.userId}`}))`;

    const updated = await tx.protocolStakedClaim.updateMany({
      where: { id: claimId, status: "active" },
      data: { status: "slashed", slashedAt: new Date() },
    });
    if (updated.count !== 1) {
      throw new StakeError("Active stake already slashed", 409);
    }

    // H-V4-31: Atomic floor at 0 prevents negative reputation under concurrent updates.
    const updatedUsers = await tx.$executeRaw`
      UPDATE "User"
      SET "protocolReputationScore" = GREATEST(0, "protocolReputationScore" - ${claim.stakeReputation})
      WHERE "id" = ${claim.userId}
    `;
    if (updatedUsers === 0) {
      throw new StakeError("User not found", 404);
    }

    return tx.protocolStakedClaim.findUnique({
      where: { id: claimId },
      select: {
        id: true,
        commentId: true,
        stakerWallet: true,
        stakeReputation: true,
        status: true,
        slashedAt: true,
        createdAt: true,
      },
    });
  });
}

export async function getStakesForComment(commentId: string) {
  return prisma.protocolStakedClaim.findMany({
    where: { commentId },
    orderBy: { createdAt: "desc" },
    select: {
      id: true,
      commentId: true,
      stakerWallet: true,
      stakeReputation: true,
      status: true,
      slashedAt: true,
      createdAt: true,
    },
  });
}
