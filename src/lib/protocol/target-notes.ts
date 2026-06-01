import { prisma } from "@/lib/prisma";

/** Helpful community notes for a target thread — trust read API (no moderation UI). */
export async function getHelpfulNotesForTarget(appId: string, targetHash: string, limit = 10) {
  return prisma.protocolCommunityNote.findMany({
    where: {
      appId,
      status: "helpful",
      comment: { targetHash, hidden: false },
    },
    orderBy: { reputationWeight: "desc" },
    take: limit,
    select: {
      id: true,
      noteBody: true,
      authorWallet: true,
      targetCommentId: true,
      reputationWeight: true,
      sources: true,
      createdAt: true,
    },
  });
}
