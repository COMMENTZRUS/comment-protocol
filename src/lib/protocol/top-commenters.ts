import { prisma } from "@/lib/prisma";
import { canonicalizeCategoryTag } from "@/lib/protocol/category";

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
  const safeLimit = Number.isFinite(limit)
    ? Math.min(100, Math.max(1, Math.trunc(limit)))
    : 20;
  const canonicalKnown = categoryTag ? canonicalizeCategoryTag(categoryTag) : null;
  const canonicalCategory = canonicalKnown ?? (categoryTag?.trim() || null);
  const categoryVariants = canonicalCategory
    ? Array.from(new Set([canonicalCategory, canonicalCategory.toLowerCase()]))
    : [];

  const rows = await prisma.protocolComment.groupBy({
    by: ["authorWallet"],
    where: {
      appId,
      hidden: false,
      ...(canonicalKnown
        ? { categoryTag: { in: categoryVariants } }
        : canonicalCategory
          ? { categoryTag: { equals: canonicalCategory, mode: "insensitive" } }
          : {}),
    },
    _count: { id: true },
    orderBy: { _count: { id: "desc" } },
    take: safeLimit,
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
