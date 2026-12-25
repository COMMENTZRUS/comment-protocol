import { prisma } from "@/lib/prisma";
import { EXCLUDE_HEADLINE_MIRROR_WHERE } from "@/lib/protocol/category";
import { getTopCommenters } from "@/lib/protocol/top-commenters";

export type AppAnalytics = {
  appId: string;
  periodDays: number;
  totalComments: number;
  verifiedHumanComments: number;
  committedComments: number;
  uniqueAuthors: number;
  topCommenters: Awaited<ReturnType<typeof getTopCommenters>>;
  topThreads: { targetHash: string; targetId: string; commentCount: number }[];
};

export async function getAppAnalytics(appId: string, periodDays = 30): Promise<AppAnalytics> {
  const days = Math.min(365, Math.max(1, periodDays));
  const since = new Date(Date.now() - days * 86_400_000);

  const baseWhere = {
    appId,
    hidden: false,
    ...EXCLUDE_HEADLINE_MIRROR_WHERE,
    createdAt: { gte: since },
  };

  const [totalComments, committedComments, verifiedHumanComments, authors, threadGroups, topCommenters] =
    await Promise.all([
      prisma.protocolComment.count({ where: baseWhere }),
      prisma.protocolComment.count({
        where: { ...baseWhere, commitmentStatus: "committed" },
      }),
      prisma.protocolComment.count({
        where: { ...baseWhere, user: { humanityTier: { gte: 1 } } },
      }),
      prisma.protocolComment.findMany({
        where: baseWhere,
        select: { authorWallet: true },
        distinct: ["authorWallet"],
      }),
      prisma.protocolComment.groupBy({
        by: ["targetHash", "targetId"],
        where: { ...baseWhere, parentId: null },
        _count: { id: true },
        orderBy: { _count: { id: "desc" } },
        take: 10,
      }),
      getTopCommenters(appId, 10),
    ]);

  return {
    appId,
    periodDays: days,
    totalComments,
    verifiedHumanComments,
    committedComments,
    uniqueAuthors: authors.length,
    topCommenters,
    topThreads: threadGroups.map((g) => ({
      targetHash: g.targetHash,
      targetId: g.targetId,
      commentCount: g._count.id,
    })),
  };
}
