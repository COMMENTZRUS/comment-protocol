import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { stripWww } from "@/lib/hostname";
import { sha256Hex, targetHash } from "@/lib/protocol/target";

export type CommentAuthorLike = {
  userId?: string | null;
  authorWallet?: string | null;
};

function authorMemberKey(author: CommentAuthorLike): string | null {
  if (typeof author.userId === "string" && author.userId.length > 0) {
    return `u:${author.userId}`;
  }
  if (typeof author.authorWallet === "string" && author.authorWallet.length > 0) {
    return `w:${author.authorWallet}`;
  }
  return null;
}

/**
 * Counts unique users who have commented on a single domain across both web
 * `Comment` rows and visible `ProtocolComment` rows.
 */
export function countUniqueDomainMembers(
  webComments: ReadonlyArray<{ userId: string }>,
  protocolComments: ReadonlyArray<CommentAuthorLike>
): number {
  const members = new Set<string>();
  for (const row of webComments) {
    const key = authorMemberKey(row);
    if (key) members.add(key);
  }
  for (const row of protocolComments) {
    const key = authorMemberKey(row);
    if (key) members.add(key);
  }
  return members.size;
}

/**
 * Computes the number of unique commenters for every domain in `domains`
 * (combining `Comment.userId` per `domainId` and visible `ProtocolComment`
 * authors whose `url`/`domain` target resolves to the same apex hostname).
 */
export async function getUniqueMemberCountsByDomain(
  domains: ReadonlyArray<{ id: string; hostname: string }>
): Promise<Map<string, number>> {
  const result = new Map<string, number>();
  if (domains.length === 0) return result;

  const domainIds = domains.map((d) => d.id);
  const apexByDomainId = new Map<string, string>();
  const targetApexSet = new Set<string>();
  for (const d of domains) {
    const apex = stripWww(d.hostname);
    apexByDomainId.set(d.id, apex);
    if (apex) targetApexSet.add(apex);
  }

  const targetApexList = Array.from(targetApexSet);
  const queryApexSet = new Set<string>(targetApexList);
  if (queryApexSet.has("topnews.network")) {
    queryApexSet.add("toptop.network");
  }
  const queryApexList = Array.from(queryApexSet);
  const legacyDomainTargets = Array.from(
    new Set(queryApexList.flatMap((apex) => [apex, `www.${apex}`]))
  );
  const legacyDomainHashes = Array.from(
    new Set(
      queryApexList.flatMap((apex) => [
        targetHash("domain", apex),
        sha256Hex(`domain:www.${apex}`),
      ])
    )
  );

  type ProtoMemberRow = {
    apex: string | null;
    userId: string | null;
    authorWallet: string | null;
  };

  const fetchProtocolMembers = async (): Promise<ProtoMemberRow[]> => {
    if (queryApexList.length === 0) return [];
    if (typeof prisma.$queryRaw === "function") {
      // C-V4-12: Scoped SQL GROUP BY filtered strictly to the requested normalized
      // hostnames via indexed `targetDomain` plus an indexed `targetHash` legacy
      // fallback for pre-backfill `targetType = 'domain'` rows (never a full-table scan).
      return prisma.$queryRaw<ProtoMemberRow[]>`
        SELECT
          LOWER("targetDomain") AS "apex",
          "userId",
          "authorWallet"
        FROM "ProtocolComment"
        WHERE "hidden" = false
          AND "targetDomain" IN (${Prisma.join(queryApexList)})
        GROUP BY 1, "userId", "authorWallet"
        UNION
        SELECT
          REGEXP_REPLACE(LOWER("targetId"), '^www\\.', '') AS "apex",
          "userId",
          "authorWallet"
        FROM "ProtocolComment"
        WHERE "hidden" = false
          AND "targetDomain" IS NULL
          AND "targetType" = 'domain'
          AND "targetHash" IN (${Prisma.join(legacyDomainHashes)})
          AND LOWER("targetId") IN (${Prisma.join(legacyDomainTargets)})
        GROUP BY 1, "userId", "authorWallet"
      `;
    }
    const rows = await prisma.protocolComment.findMany({
      where: {
        hidden: false,
        OR: [
          { targetDomain: { in: queryApexList } },
          {
            targetDomain: null,
            targetType: "domain",
            targetHash: { in: legacyDomainHashes },
          },
        ],
      },
      select: {
        targetDomain: true,
        targetId: true,
        userId: true,
        authorWallet: true,
      },
      distinct: ["targetDomain", "targetId", "userId", "authorWallet"],
    });
    return rows.map((r) => ({
      apex: r.targetDomain
        ? stripWww(r.targetDomain)
        : stripWww(r.targetId),
      userId: r.userId,
      authorWallet: r.authorWallet,
    }));
  };

  const [webAuthorPairs, protoAuthors] = await Promise.all([
    prisma.comment
      .findMany({
        where: { domainId: { in: domainIds } },
        select: { domainId: true, userId: true },
        distinct: ["domainId", "userId"],
      })
      .catch(() => []),
    fetchProtocolMembers().catch(() => [] as ProtoMemberRow[]),
  ]);

  const membersByDomainId = new Map<string, Set<string>>();
  for (const row of webAuthorPairs) {
    if (!row.domainId) continue;
    const key = authorMemberKey({ userId: row.userId });
    if (!key) continue;
    let set = membersByDomainId.get(row.domainId);
    if (!set) {
      set = new Set<string>();
      membersByDomainId.set(row.domainId, set);
    }
    set.add(key);
  }

  const membersByApex = new Map<string, Set<string>>();
  for (const row of protoAuthors) {
    const rawApex = row.apex ? stripWww(row.apex) : null;
    const apex = rawApex === "toptop.network" ? "topnews.network" : rawApex;
    if (!apex || !targetApexSet.has(apex)) continue;
    const key = authorMemberKey(row);
    if (!key) continue;
    let set = membersByApex.get(apex);
    if (!set) {
      set = new Set<string>();
      membersByApex.set(apex, set);
    }
    set.add(key);
  }

  for (const d of domains) {
    const combined = new Set<string>(membersByDomainId.get(d.id));
    const apex = apexByDomainId.get(d.id);
    if (apex) {
      const protoSet = membersByApex.get(apex);
      if (protoSet) {
        for (const key of protoSet) combined.add(key);
      }
    }
    result.set(d.id, combined.size);
  }

  return result;
}
