import type { Comment, User } from "@prisma/client";
import { hnFrontpageRank } from "@/lib/hn-rank";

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

function authorLabel(user: User): string {
  if (user.username) return user.username;
  const tail = user.privyDid.split(":").pop() ?? user.privyDid;
  return tail.length > 10 ? `${tail.slice(0, 6)}…${tail.slice(-4)}` : tail;
}

type Row = Comment & { user: User };

function sortChildren(nodes: CommentNode[], now: Date): void {
  nodes.sort(
    (a, b) =>
      hnFrontpageRank(b.score, new Date(b.createdAt), now) -
      hnFrontpageRank(a.score, new Date(a.createdAt), now)
  );
  for (const n of nodes) {
    if (n.children.length > 0) sortChildren(n.children, now);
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
    if (node.parentId && map.has(node.parentId)) {
      map.get(node.parentId)!.children.push(node);
    } else {
      roots.push(node);
    }
  }
  sortChildren(roots, now);
  return roots;
}
