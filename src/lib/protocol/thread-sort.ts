import type { ProtocolCommentTreeNode } from "./service";

export type ThreadSort = "newest" | "oldest" | "reputation" | "verified_human_first" | "controversial";
export type ThreadFilter = "all" | "verified_human" | "high_reputation" | "staked_claims";

export const HIGH_REPUTATION_THRESHOLD = 25;

export type TrustEnrichedNode = ProtocolCommentTreeNode & {
  authorHumanityTier: number;
  authorReputation: number;
  verifiedOnChain: boolean;
  onChainBatchId: string | null;
};

function freshnessScore(iso: string): number {
  const ageMs = Date.now() - new Date(iso).getTime();
  const hours = Math.max(1, ageMs / 3_600_000);
  return 1 / Math.log10(hours + 10);
}

function nodeSortScore(node: TrustEnrichedNode, sort: ThreadSort): number {
  if (sort === "newest" || sort === "oldest") {
    return new Date(node.createdAt).getTime();
  }
  if (sort === "controversial") {
    const total = node.upvotes + node.downvotes;
    if (total === 0) return 0;
    return Math.min(node.upvotes, node.downvotes) / total;
  }
  if (sort === "verified_human_first") {
    const human = node.authorHumanityTier >= 1 ? 1000 : 0;
    return human + node.authorReputation + freshnessScore(node.createdAt) * 10;
  }
  // reputation (default)
  const humanBoost = node.authorHumanityTier >= 1 ? 50 : 0;
  const voteWeight = Math.max(0, node.upvotes - node.downvotes);
  const chainBoost = node.verifiedOnChain ? 25 : 0;
  return node.authorReputation * 2 + humanBoost + voteWeight * 3 + chainBoost + freshnessScore(node.createdAt) * 5;
}

function compareNodes(a: TrustEnrichedNode, b: TrustEnrichedNode, sort: ThreadSort): number {
  const sa = nodeSortScore(a, sort);
  const sb = nodeSortScore(b, sort);
  if (sort === "newest") {
    if (sb !== sa) return sb - sa;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  }
  if (sort === "oldest") {
    if (sa !== sb) return sa - sb;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  }
  if (sb !== sa) return sb - sa;
  return new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
}

export function sortCommentTree(nodes: TrustEnrichedNode[], sort: ThreadSort): void {
  nodes.sort((a, b) => compareNodes(a, b, sort));
  for (const node of nodes) {
    sortCommentTree(node.replies as TrustEnrichedNode[], sort);
  }
}

export function filterCommentTree(
  nodes: TrustEnrichedNode[],
  filter: ThreadFilter,
): TrustEnrichedNode[] {
  if (filter === "all") return nodes;

  if (filter === "verified_human") {
    return nodes
      .filter((n) => n.authorHumanityTier >= 1)
      .map((n) => ({
        ...n,
        replies: filterCommentTree(n.replies as TrustEnrichedNode[], filter),
      }));
  }

  if (filter === "high_reputation") {
    return nodes
      .filter((n) => n.authorReputation >= HIGH_REPUTATION_THRESHOLD)
      .map((n) => ({
        ...n,
        replies: filterCommentTree(n.replies as TrustEnrichedNode[], filter),
      }));
  }

  if (filter === "staked_claims") {
    return nodes
      .filter((n) => n.hasActiveStake === true)
      .map((n) => ({
        ...n,
        replies: filterCommentTree(n.replies as TrustEnrichedNode[], filter),
      }));
  }

  return nodes;
}
