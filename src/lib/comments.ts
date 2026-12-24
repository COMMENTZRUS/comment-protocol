import type { Comment } from "@prisma/client";
import type { CommenterBadgeSummary, EarnedEmojiBadge } from "@/lib/badges";
import { hnFrontpageRank } from "@/lib/hn-rank";
import { HUMANITY_TIER_VERIFIED_HUMAN } from "@/lib/protocol/humanity";

const MAX_REPLY_DEPTH = 20;

export type CommentNode = {
  id: string;
  body: string;
  createdAt: string;
  parentId: string | null;
  authorLabel: string;
  /** When set, links to `/user/{authorUsername}` (Hacker News–style profile). */
  authorUsername: string | null;
  authorUserId: string;
  score: number;
  /** Optional public http(s) URL of the specific page commented on. */
  pageUrl?: string | null;
  /** Internal vote-endpoint discriminator (never surfaced differently in UI). */
  source?: "comment" | "protocol";
  /** SHA-256 hex of IPFS CID for protocol comments (enables signed vote.v1 / delete.v1). */
  cidHash?: string | null;
  humanityTier?: number;
  authorReputation?: number;
  authorBadges?: EarnedEmojiBadge[];
  authorStreakDays?: number;
  authorHumanityVerified?: boolean;
  authorGitcoinVerified?: boolean;
  authorOg69Verified?: boolean;
  authorReputationUsdc?: number;
  commitmentStatus?: string;
  verifiedOnChain?: boolean;
  onChainBatchId?: string | null;
  children: CommentNode[];
};

export type CommentAuthorLike = {
  id: string;
  username: string | null;
  karma?: number;
  humanityTier?: number | null;
  protocolReputationScore?: number | null;
  privyDid?: string | null;
};

function authorLabel(user: CommentAuthorLike): string {
  if (user.username) return user.username;
  const tail = user.id;
  return tail.length > 10 ? `${tail.slice(0, 6)}…${tail.slice(-4)}` : tail;
}

type Row = Comment & { user: CommentAuthorLike };

function sortChildrenIterative(roots: CommentNode[], now: Date): void {
  const rankCompare = (a: CommentNode, b: CommentNode) =>
    hnFrontpageRank(b.score, new Date(b.createdAt), now) -
    hnFrontpageRank(a.score, new Date(a.createdAt), now);

  roots.sort(rankCompare);
  const visited = new Set<string>();
  const stack: Array<{ node: CommentNode; depth: number }> = [];
  for (const root of roots) {
    if (!visited.has(root.id)) {
      visited.add(root.id);
      stack.push({ node: root, depth: 0 });
    }
  }

  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current.depth >= MAX_REPLY_DEPTH) {
      current.node.children = [];
      continue;
    }
    const uniqueChildren: CommentNode[] = [];
    for (const child of current.node.children) {
      if (!visited.has(child.id)) {
        visited.add(child.id);
        uniqueChildren.push(child);
      }
    }
    uniqueChildren.sort(rankCompare);
    current.node.children = uniqueChildren;
    for (const child of uniqueChildren) {
      stack.push({ node: child, depth: current.depth + 1 });
    }
  }
}

export function buildCommentTree(rows: Row[], now = new Date()): CommentNode[] {
  const map = new Map<string, CommentNode>();
  for (const row of rows) {
    map.set(row.id, {
      id: row.id,
      body: row.body,
      createdAt: row.createdAt.toISOString(),
      parentId: row.parentId,
      authorLabel: authorLabel(row.user),
      authorUsername: row.user.username ?? null,
      authorUserId: row.userId,
      score: row.score,
      pageUrl: row.pageUrl ?? null,
      source: "comment",
      humanityTier: row.user.humanityTier ?? 0,
      authorReputation: row.user.protocolReputationScore ?? 0,
      children: [],
    });
  }
  const roots: CommentNode[] = [];
  for (const node of map.values()) {
    if (node.parentId && node.parentId !== node.id && map.has(node.parentId)) {
      map.get(node.parentId)!.children.push(node);
    } else {
      roots.push(node);
    }
  }
  sortChildrenIterative(roots, now);
  return roots;
}

export type ProtocolCommentLike = {
  id: string;
  body: string;
  createdAt: Date;
  parentId: string | null;
  targetId: string;
  authorWallet: string;
  userId: string | null;
  score: number;
  cidHash?: string | null;
  commitmentStatus: string;
  onChainBatchId: bigint | string | null;
  user: {
    id: string;
    username: string | null;
    humanityTier?: number | null;
    protocolReputationScore?: number | null;
  } | null;
};

/**
 * Builds a single unified comment tree combining web `Comment` rows and
 * `ProtocolComment` rows with identical rendering and HN ranking.
 */
export function buildUnifiedDomainCommentTree(
  webRows: Row[],
  protocolRows: ProtocolCommentLike[],
  now = new Date()
): CommentNode[] {
  const map = new Map<string, CommentNode>();

  for (const row of webRows) {
    map.set(row.id, {
      id: row.id,
      body: row.body,
      createdAt: row.createdAt.toISOString(),
      parentId: row.parentId,
      authorLabel: authorLabel(row.user),
      authorUsername: row.user.username ?? null,
      authorUserId: row.userId,
      score: row.score,
      pageUrl: row.pageUrl ?? null,
      source: "comment",
      humanityTier: row.user.humanityTier ?? 0,
      authorReputation: row.user.protocolReputationScore ?? 0,
      children: [],
    });
  }

  for (const row of protocolRows) {
    if (map.has(row.id)) continue;
    const uname = row.user?.username ?? null;
    const fallback =
      row.authorWallet.length > 10
        ? `${row.authorWallet.slice(0, 4)}…${row.authorWallet.slice(-4)}`
        : row.authorWallet || "anon";
    map.set(row.id, {
      id: row.id,
      body: row.body,
      createdAt: row.createdAt.toISOString(),
      parentId: row.parentId,
      authorLabel: uname ?? fallback,
      authorUsername: uname,
      authorUserId: row.userId ?? "",
      score: row.score,
      pageUrl: /^https?:\/\//i.test(row.targetId) ? row.targetId : null,
      source: "protocol",
      cidHash: row.cidHash ?? null,
      humanityTier: row.user?.humanityTier ?? 0,
      authorReputation: row.user?.protocolReputationScore ?? 0,
      commitmentStatus: row.commitmentStatus,
      verifiedOnChain: row.commitmentStatus === "committed",
      onChainBatchId: row.onChainBatchId != null ? row.onChainBatchId.toString() : null,
      children: [],
    });
  }

  const roots: CommentNode[] = [];
  for (const node of map.values()) {
    if (node.parentId && node.parentId !== node.id && map.has(node.parentId)) {
      map.get(node.parentId)!.children.push(node);
    } else {
      roots.push(node);
    }
  }
  sortChildrenIterative(roots, now);
  return roots;
}

/**
 * Iteratively attaches batched commenter badge summaries (`authorBadges`,
 * `authorStreakDays`, `authorHumanityVerified`, `authorGitcoinVerified`,
 * `authorOg69Verified`, `authorReputationUsdc`) to every node in a comment tree.
 */
export function enrichCommentTreeWithBadges(
  roots: CommentNode[],
  summaryMap: Map<string, CommenterBadgeSummary>,
  walletByCommentId?: Map<string, string>,
): CommentNode[] {
  if (roots.length === 0) return roots;
  const visited = new Set<string>();
  const stack: CommentNode[] = [...roots];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (visited.has(node.id)) continue;
    visited.add(node.id);

    const wallet = walletByCommentId?.get(node.id);
    const summary =
      (node.authorUserId ? summaryMap.get(node.authorUserId) : undefined) ??
      (wallet ? summaryMap.get(wallet) ?? summaryMap.get(wallet.toLowerCase()) : undefined) ??
      (node.authorUsername ? summaryMap.get(node.authorUsername.toLowerCase()) : undefined);

    if (summary) {
      node.authorBadges = summary.badges;
      node.authorStreakDays = summary.streakDays;
      node.authorHumanityVerified = summary.humanityVerified;
      node.authorGitcoinVerified = summary.gitcoinVerified;
      node.authorOg69Verified = summary.og69Verified;
      node.authorReputationUsdc = summary.reputationUsdc;
      if (summary.humanityVerified || summary.gitcoinVerified) {
        node.humanityTier = Math.max(
          node.humanityTier ?? 0,
          HUMANITY_TIER_VERIFIED_HUMAN,
        );
      }
    } else {
      node.authorBadges = node.authorBadges ?? [];
      node.authorStreakDays = node.authorStreakDays ?? 0;
      node.authorHumanityVerified = node.authorHumanityVerified ?? false;
      node.authorGitcoinVerified = node.authorGitcoinVerified ?? false;
      node.authorOg69Verified = node.authorOg69Verified ?? false;
      node.authorReputationUsdc = node.authorReputationUsdc ?? 0;
    }

    for (const child of node.children) {
      if (!visited.has(child.id)) stack.push(child);
    }
  }
  return roots;
}
