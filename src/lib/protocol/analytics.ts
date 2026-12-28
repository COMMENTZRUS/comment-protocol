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

type AnalyticsCountsRow = {
  totalComments: number | bigint;
  committedComments: number | bigint;
  verifiedHumanComments: number | bigint;
  uniqueAuthors: number | bigint;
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

  const fetchCounts = async (): Promise<{
    totalComments: number;
    committedComments: number;
    verifiedHumanComments: number;
    uniqueAuthors: number;
  }> => {
    if (typeof prisma.$queryRaw === "function") {
      // H-V4-30: Compute all 4 aggregates including COUNT(DISTINCT authorWallet) in SQL
      // without transferring unbounded distinct author rows over the wire.
      const rows = await prisma.$queryRaw<AnalyticsCountsRow[]>`
        SELECT
          COUNT(*)::int AS "totalComments",
          COUNT(*) FILTER (WHERE pc."commitmentStatus" = 'committed')::int AS "committedComments",
          COUNT(*) FILTER (WHERE u."humanityTier" >= 1)::int AS "verifiedHumanComments",
          COUNT(DISTINCT pc."authorWallet")::int AS "uniqueAuthors"
        FROM "ProtocolComment" pc
        LEFT JOIN "User" u ON u."id" = pc."userId"
        WHERE pc."appId" = ${appId}
          AND pc."hidden" = false
          AND pc."createdAt" >= ${since}
          AND LOWER(pc."client") <> 'topnews-headline'
          AND pc."targetId" NOT ILIKE '%/headline/%'
      `;
      const agg = rows[0];
      return {
        totalComments: Number(agg?.totalComments ?? 0),
        committedComments: Number(agg?.committedComments ?? 0),
        verifiedHumanComments: Number(agg?.verifiedHumanComments ?? 0),
        uniqueAuthors: Number(agg?.uniqueAuthors ?? 0),
      };
    }

    const [totalComments, committedComments, verifiedHumanComments, authors] =
      await Promise.all([
        prisma.protocolComment.count({ where: baseWhere }),
        prisma.protocolComment.count({
          where: { ...baseWhere, commitmentStatus: "committed" },
        }),
        prisma.protocolComment.count({
          where: { ...baseWhere, user: { humanityTier: { gte: 1 } } },
        }),
        prisma.protocolComment.groupBy({
          by: ["authorWallet"],
          where: baseWhere,
        }),
      ]);
    return {
      totalComments,
      committedComments,
      verifiedHumanComments,
      uniqueAuthors: authors.length,
    };
  };

  const [counts, threadGroups, topCommenters] = await Promise.all([
    fetchCounts(),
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
    totalComments: counts.totalComments,
    verifiedHumanComments: counts.verifiedHumanComments,
    committedComments: counts.committedComments,
    uniqueAuthors: counts.uniqueAuthors,
    topCommenters,
    topThreads: threadGroups.map((g) => ({
      targetHash: g.targetHash,
      targetId: g.targetId,
      commentCount: g._count.id,
    })),
  };
}
