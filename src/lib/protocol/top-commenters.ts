import { prisma } from "@/lib/prisma";

export type TopCommenter = {
  wallet: string;
  username: string | null;
  commentCount: number;
  protocolReputationScore: number;
  humanityTier: number;
  topCategory: string | null;
};

export async function getTopCommenters(
  appId: string,
  limit = 20,
  categoryTag?: string | null,
): Promise<TopCommenter[]> {
  const rows = await prisma.protocolComment.groupBy({
    by: ["authorWallet"],
    where: {
      appId,
      hidden: false,
      ...(categoryTag ? { categoryTag } : {}),
    },
    _count: { id: true },
    orderBy: { _count: { id: "desc" } },
    take: limit,
  });

  if (rows.length === 0) return [];

  const wallets = rows.map((r) => r.authorWallet);
  const users = await prisma.user.findMany({
    where: { walletAddress: { in: wallets } },
    select: {
      walletAddress: true,
      username: true,
      protocolReputationScore: true,
      humanityTier: true,
      categoryReputation: true,
    },
  });
  const userByWallet = new Map(users.map((u) => [u.walletAddress!, u]));

  return rows
    .map((row) => {
      const user = userByWallet.get(row.authorWallet);
      const categories =
        user?.categoryReputation && typeof user.categoryReputation === "object"
          ? (user.categoryReputation as Record<string, number>)
          : {};
      const topCategory =
        Object.entries(categories).sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;

      return {
        wallet: row.authorWallet,
        username: user?.username ?? null,
        commentCount: row._count.id,
        protocolReputationScore: user?.protocolReputationScore ?? 0,
        humanityTier: user?.humanityTier ?? 0,
        topCategory,
      };
    })
    .sort((a, b) => b.protocolReputationScore - a.protocolReputationScore || b.commentCount - a.commentCount);
}
