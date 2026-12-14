import { prisma } from "@/lib/prisma";
import { extractApexHostFromTarget, stripWww } from "@/lib/hostname";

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

  const [webAuthorPairs, protoAuthors] = await Promise.all([
    prisma.comment
      .findMany({
        where: { domainId: { in: domainIds } },
        select: { domainId: true, userId: true },
        distinct: ["domainId", "userId"],
      })
      .catch(() => []),
    prisma.protocolComment
      .findMany({
        where: {
          hidden: false,
          targetType: { in: ["url", "domain"] },
        },
        select: {
          targetType: true,
          targetId: true,
          userId: true,
          authorWallet: true,
        },
        distinct: ["targetType", "targetId", "userId", "authorWallet"],
      })
      .catch(() => []),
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
    const apex = extractApexHostFromTarget(row.targetType, row.targetId);
    if (!apex) continue;
    let matchedApex: string | null = targetApexSet.has(apex) ? apex : null;
    if (!matchedApex) {
      const parts = apex.split(".");
      if (parts.length > 2) {
        const parent = parts.slice(-2).join(".");
        if (targetApexSet.has(parent)) matchedApex = parent;
      }
    }
    if (!matchedApex) continue;
    const key = authorMemberKey(row);
    if (!key) continue;
    let set = membersByApex.get(matchedApex);
    if (!set) {
      set = new Set<string>();
      membersByApex.set(matchedApex, set);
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
