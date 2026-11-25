import type { Comment } from "@prisma/client";
import { hnFrontpageRank } from "@/lib/hn-rank";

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
  humanityTier?: number;
  authorReputation?: number;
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
