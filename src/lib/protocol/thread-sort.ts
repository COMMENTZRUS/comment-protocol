import { HUMANITY_TIER_VERIFIED_HUMAN } from "./humanity";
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
    const human = node.authorHumanityTier >= HUMANITY_TIER_VERIFIED_HUMAN ? 1000 : 0;
    return human + node.authorReputation + freshnessScore(node.createdAt) * 10;
  }
  // reputation (default)
  const humanBoost = node.authorHumanityTier >= HUMANITY_TIER_VERIFIED_HUMAN ? 50 : 0;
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

export type ThreadTreeFilterOptions = {
  minHumanityTier?: number | null;
  minReputation?: number | null;
  excludedIds?: ReadonlySet<string> | null;
};

export function filterCommentTree(
  nodes: TrustEnrichedNode[],
  filter: ThreadFilter,
  opts?: ThreadTreeFilterOptions,
): TrustEnrichedNode[] {
  const minTierFromFilter = filter === "verified_human" ? HUMANITY_TIER_VERIFIED_HUMAN : 0;
  const minTierFromLens =
    typeof opts?.minHumanityTier === "number" && opts.minHumanityTier > 0
      ? opts.minHumanityTier
      : 0;
  const effectiveMinTier = Math.max(minTierFromFilter, minTierFromLens);

  const minRepFromFilter = filter === "high_reputation" ? HIGH_REPUTATION_THRESHOLD : 0;
  const minRepFromLens =
    typeof opts?.minReputation === "number" && opts.minReputation > 0
      ? opts.minReputation
      : 0;
  const effectiveMinRep = Math.max(minRepFromFilter, minRepFromLens);

  const requireStake = filter === "staked_claims";
  const excludedIds = opts?.excludedIds ?? null;

  if (
    effectiveMinTier <= 0 &&
    effectiveMinRep <= 0 &&
    !requireStake &&
    (!excludedIds || excludedIds.size === 0)
  ) {
    return nodes;
  }

  // Pruning in tree order guarantees replies to lens-filtered parents are pruned
  // cleanly rather than promoted to top-level roots (M-V4-14, L-V4-26).
  return nodes
    .filter((n) => {
      if (excludedIds && excludedIds.has(n.id)) return false;
      if (effectiveMinTier > 0 && n.authorHumanityTier < effectiveMinTier) return false;
      if (effectiveMinRep > 0 && n.authorReputation < effectiveMinRep) return false;
      if (requireStake && n.hasActiveStake !== true) return false;
      return true;
    })
    .map((n) => ({
      ...n,
      replies: filterCommentTree(n.replies as TrustEnrichedNode[], filter, opts),
    }));
}
