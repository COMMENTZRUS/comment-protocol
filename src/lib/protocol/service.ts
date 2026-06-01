import { prisma } from "@/lib/prisma";

import type { CanonicalCommentV1 } from "./constants";

import { MAX_BODY_LENGTH } from "./constants";

import { attachSignature } from "./canonical-comment";

import { categoryTagFromTargetId } from "./category";

import { bumpReputationOnComment } from "./reputation";
import { maybeBumpWalletAgedTier } from "./wallet-aged-tier";

import type { TrustEnrichedNode } from "./thread-sort";
import { filterCommentTree, sortCommentTree, type ThreadFilter, type ThreadSort } from "./thread-sort";

import { checkThreadGate } from "./thread-gate";
import {
  commentIdsWithOpenReports,
  getLensRules,
} from "./moderation-latent";
import { getAppPolicy } from "./app-policy";
import { resolveAuthorDisplay, linkWalletToUser } from "./identity";

import { pinCommentObject, verifyCidHash } from "./ipfs";

import { isValidSolanaPubkey, verifyCommentSignature } from "./signature";

import { targetHash } from "./target";



export type ProtocolCommentTreeNode = {

  id: string;

  appId: string;

  targetHash: string;

  targetId: string;

  authorWallet: string;

  authorUsername: string | null;

  parentId: string | null;

  body: string;

  bodyFormat: string;

  cid: string;

  score: number;

  upvotes: number;

  downvotes: number;

  commitmentStatus: string;

  categoryTag: string | null;

  authorHumanityTier: number;

  authorReputation: number;

  verifiedOnChain: boolean;

  onChainBatchId: string | null;

  commentKind: string;

  agentDid: string | null;

  hasActiveStake: boolean;

  createdAt: string;

  replies: ProtocolCommentTreeNode[];

};



type CommentRow = {

  id: string;

  appId: string;

  targetHash: string;

  targetId: string;

  authorWallet: string;

  userId: string | null;

  parentId: string | null;

  body: string;

  bodyFormat: string;

  cid: string;

  score: number;

  upvotes: number;

  downvotes: number;

  commitmentStatus: string;

  categoryTag: string | null;

  createdAt: Date;

  hidden: boolean;

  onChainBatchId: bigint | null;

  commentKind: string;

  agentDid: string | null;

  user: { humanityTier: number; protocolReputationScore: number } | null;

};



async function rowToNode(row: CommentRow, stakedIds?: Set<string>): Promise<ProtocolCommentTreeNode> {

  return {

    id: row.id,

    appId: row.appId,

    targetHash: row.targetHash,

    targetId: row.targetId,

    authorWallet: row.authorWallet,

    authorUsername: await resolveAuthorDisplay(row.authorWallet, row.userId),

    parentId: row.parentId,

    body: row.body,

    bodyFormat: row.bodyFormat,

    cid: row.cid,

    score: row.score,

    upvotes: row.upvotes,

    downvotes: row.downvotes,

    commitmentStatus: row.commitmentStatus,

    categoryTag: row.categoryTag,

    authorHumanityTier: row.user?.humanityTier ?? 0,

    authorReputation: row.user?.protocolReputationScore ?? 0,

    verifiedOnChain: row.commitmentStatus === "committed",

    onChainBatchId: row.onChainBatchId?.toString() ?? null,

    commentKind: row.commentKind ?? "human",

    agentDid: row.agentDid ?? null,

    hasActiveStake: stakedIds?.has(row.id) ?? false,

    createdAt: row.createdAt.toISOString(),

    replies: [],

  };

}



async function buildTree(rows: CommentRow[], stakedIds?: Set<string>): Promise<ProtocolCommentTreeNode[]> {

  const map = new Map<string, ProtocolCommentTreeNode>();

  for (const row of rows) {

    map.set(row.id, await rowToNode(row, stakedIds));

  }

  const roots: ProtocolCommentTreeNode[] = [];

  for (const node of map.values()) {

    if (node.parentId && map.has(node.parentId)) {

      map.get(node.parentId)!.replies.push(node);

    } else {

      roots.push(node);

    }

  }

  return roots;

}



export async function ingestSignedComment(

  signed: CanonicalCommentV1,

  opts: { appId: string; userId?: string | null; parentProtocolId?: string | null },

): Promise<{ id: string; cid: string; targetHash: string }> {

  if (signed.schema !== "comment.v1" || signed.protocol !== "comment-protocol") {

    throw new Error("Unsupported comment schema");

  }

  if (!isValidSolanaPubkey(signed.author)) {

    throw new Error("Invalid author wallet");

  }

  if (signed.body.length === 0 || signed.body.length > MAX_BODY_LENGTH) {

    throw new Error(`Body must be 1–${MAX_BODY_LENGTH} characters`);

  }

  const expectedTargetHash = targetHash(signed.target.type, signed.target.id);

  if (signed.target_hash !== expectedTargetHash) {

    throw new Error("target_hash mismatch");

  }

  if (!verifyCommentSignature(signed)) {

    throw new Error("Invalid signature");

  }



  const app = await prisma.protocolApp.findUnique({ where: { id: opts.appId } });

  if (!app) throw new Error("Unknown appId");

  let humanityTier = 0;
  let reputation = 0;
  if (opts.userId) {
    const u = await prisma.user.findUnique({
      where: { id: opts.userId },
      select: { humanityTier: true, protocolReputationScore: true },
    });
    humanityTier = u?.humanityTier ?? 0;
    reputation = u?.protocolReputationScore ?? 0;
  }

  const gate = await checkThreadGate({
    appId: opts.appId,
    targetHash: expectedTargetHash,
    humanityTier,
    reputation,
    authorWallet: signed.author,
  });
  if (!gate.allowed) {
    throw new Error(gate.reason ?? "Thread gate denied");
  }

  const commentKind = signed.comment_kind ?? "human";
  const agentDid = signed.agent_did?.trim() ?? null;
  if (commentKind === "agent") {
    if (!agentDid) throw new Error("agent_did required for agent comments");
    const policy = await getAppPolicy(opts.appId);
    if (!policy?.allowAgents) throw new Error("Agent comments not allowed for this app");
  } else if (commentKind !== "human") {
    throw new Error("Invalid comment_kind");
  }

  if (opts.userId) {

    await linkWalletToUser(opts.userId, signed.author);

  }



  if (opts.parentProtocolId) {

    const parent = await prisma.protocolComment.findFirst({

      where: {

        id: opts.parentProtocolId,

        appId: opts.appId,

        targetHash: expectedTargetHash,

      },

    });

    if (!parent) throw new Error("Parent comment not found");

  }



  const { cid, cidHash } = await pinCommentObject(signed);

  if (!verifyCidHash(cid, cidHash)) {

    throw new Error("CID hash mismatch");

  }



  const categoryTag =

    signed.target.type === "url" ? categoryTagFromTargetId(signed.target.id) : null;



  const row = await prisma.protocolComment.create({

    data: {

      appId: opts.appId,

      targetHash: expectedTargetHash,

      targetType: signed.target.type,

      targetId: signed.target.id,

      categoryTag,

      authorWallet: signed.author,

      userId: opts.userId ?? null,

      parentId: opts.parentProtocolId ?? null,

      cid,

      cidHash,

      signature: signed.signature,

      nonce: signed.nonce,

      body: signed.body,

      bodyFormat: signed.body_format,

      client: signed.client,

      commentKind,

      agentDid: commentKind === "agent" ? agentDid : null,

      commitmentStatus: "pending",

    },

  });



  void bumpReputationOnComment(opts.userId, categoryTag, { commentKind });
  void maybeBumpWalletAgedTier(opts.userId, signed.author);

  return { id: row.id, cid, targetHash: expectedTargetHash };

}



export async function getThreadByTargetHash(

  appId: string,

  targetHashValue: string,

  opts?: { sort?: string; filter?: string; lens?: string },

): Promise<ProtocolCommentTreeNode[]> {

  const sort = (opts?.sort ?? "reputation") as ThreadSort;

  let filter = (opts?.filter ?? "all") as ThreadFilter;

  const lensRules = opts?.lens ? await getLensRules(appId, opts.lens) : null;

  if (lensRules?.minHumanityTier && lensRules.minHumanityTier >= 1) {

    filter = "verified_human";

  }

  const rows = await prisma.protocolComment.findMany({

    where: { appId, targetHash: targetHashValue, hidden: false },

    orderBy: { createdAt: "asc" },

    include: {

      user: { select: { humanityTier: true, protocolReputationScore: true } },

    },

  });

  let filteredRows = rows as CommentRow[];

  if (lensRules?.minReputation && lensRules.minReputation > 0) {

    filteredRows = filteredRows.filter(

      (r) => (r.user?.protocolReputationScore ?? 0) >= lensRules.minReputation!,

    );

  }

  if (lensRules?.hideReported) {

    const reported = await commentIdsWithOpenReports(appId, targetHashValue);

    filteredRows = filteredRows.filter((r) => !reported.has(r.id));

  }

  const staked = await prisma.protocolStakedClaim.findMany({
    where: {
      commentId: { in: filteredRows.map((r) => r.id) },
      status: "active",
    },
    select: { commentId: true },
  });
  const stakedIds = new Set(staked.map((s) => s.commentId));

  const tree = (await buildTree(filteredRows, stakedIds)) as TrustEnrichedNode[];

  const filtered = filterCommentTree(tree, filter);

  sortCommentTree(filtered, sort);

  return filtered;

}



export async function getCommentById(commentId: string): Promise<ProtocolCommentTreeNode | null> {

  const row = await prisma.protocolComment.findUnique({

    where: { id: commentId },

    include: { user: { select: { humanityTier: true, protocolReputationScore: true } } },

  });

  if (!row || row.hidden) return null;

  const node = await rowToNode(row as CommentRow);

  const children = await prisma.protocolComment.findMany({

    where: { parentId: commentId, hidden: false },

    orderBy: { createdAt: "asc" },

    include: { user: { select: { humanityTier: true, protocolReputationScore: true } } },

  });

  node.replies = await Promise.all(children.map((c) => rowToNode(c as CommentRow)));

  return node;

}



export async function voteProtocolComment(

  commentId: string,

  userId: string,

  voteType: "up" | "down",

): Promise<void> {

  const comment = await prisma.protocolComment.findUnique({
    where: { id: commentId },
    include: { user: { select: { id: true } } },
  });

  if (!comment || comment.hidden) throw new Error("Comment not found");

  if (comment.userId === userId) {
    throw new Error("Cannot vote on your own comment");
  }

  const existing = await prisma.protocolCommentVote.findUnique({

    where: { userId_commentId: { userId, commentId } },

  });



  if (existing) {

    if (existing.voteType === voteType) return;

    await prisma.$transaction([

      prisma.protocolCommentVote.update({

        where: { id: existing.id },

        data: { voteType },

      }),

      prisma.protocolComment.update({

        where: { id: commentId },

        data: {

          upvotes: {

            increment: voteType === "up" ? 1 : -1,

          },

          downvotes: {

            increment: voteType === "down" ? 1 : -1,

          },

          score: {

            increment: voteType === "up" ? 2 : -2,

          },

        },

      }),

    ]);

    return;

  }



  await prisma.$transaction([

    prisma.protocolCommentVote.create({

      data: { userId, commentId, voteType },

    }),

    prisma.protocolComment.update({

      where: { id: commentId },

      data: {

        upvotes: { increment: voteType === "up" ? 1 : 0 },

        downvotes: { increment: voteType === "down" ? 1 : 0 },

        score: { increment: voteType === "up" ? 1 : -1 },

      },

    }),

  ]);

}



export async function reportProtocolComment(

  commentId: string,

  userId: string,

  reasonCode: number,

): Promise<void> {

  const comment = await prisma.protocolComment.findUnique({ where: { id: commentId } });

  if (!comment) throw new Error("Comment not found");



  await prisma.protocolReport.upsert({

    where: { userId_commentId: { userId, commentId } },

    create: { commentId, userId, reasonCode, status: "open" },

    update: { reasonCode, status: "open" },

  });

}



export async function hideProtocolComment(

  commentId: string,

  adminDid: string,

  action: string,

  note?: string,

): Promise<void> {

  await prisma.$transaction([

    prisma.protocolComment.update({

      where: { id: commentId },

      data: { hidden: true, commitmentStatus: "hidden" },

    }),

    prisma.protocolModerationAction.create({

      data: { commentId, adminDid, action, note: note ?? null },

    }),

  ]);

}



export async function getRecentComments(input: {

  appId: string;

  category?: string | null;

  page?: number;

  limit?: number;

  sort?: "newest" | "reputation";

}) {

  const page = input.page ?? 0;

  const limit = Math.min(input.limit ?? 30, 100);

  const sort = input.sort ?? "newest";

  const where = {

    appId: input.appId,

    hidden: false,

    parentId: null,

    ...(input.category ? { categoryTag: input.category } : {}),

  };



  const fetchLimit = sort === "reputation" ? Math.min(limit * 4, 200) : limit;

  const rows = await prisma.protocolComment.findMany({

    where,

    orderBy: { createdAt: "desc" },

    skip: sort === "newest" ? page * limit : 0,

    take: sort === "newest" ? limit : fetchLimit,

    include: {

      user: { select: { humanityTier: true, protocolReputationScore: true } },

    },

  });



  const mapped = await Promise.all(

    rows.map(async (row) => ({

      _id: row.id,

      author: await resolveAuthorDisplay(row.authorWallet, row.userId),

      comment: row.body,

      createdAt: row.createdAt.toISOString(),

      points: row.score,

      replies: (

        await prisma.protocolComment.findMany({

          where: { parentId: row.id },

          select: { id: true },

        })

      ).map((r) => r.id),

      item: extractItemId(row.targetId),

      category: row.categoryTag ?? "Crypto",

      commitmentStatus: row.commitmentStatus,

      verifiedOnChain: row.commitmentStatus === "committed",

      humanityTier: row.user?.humanityTier ?? 0,

      authorReputation: row.user?.protocolReputationScore ?? 0,

      onChainBatchId: row.onChainBatchId?.toString() ?? null,

    })),

  );



  if (sort === "reputation") {

    mapped.sort(

      (a, b) =>

        (b.authorReputation ?? 0) - (a.authorReputation ?? 0) ||

        b.points - a.points ||

        new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),

    );

    return mapped.slice(page * limit, page * limit + limit);

  }



  return mapped;

}



export async function getCommentsByUserId(userId: string) {

  const rows = await prisma.protocolComment.findMany({

    where: { userId, hidden: false },

    orderBy: { createdAt: "desc" },

    take: 200,

  });



  return Promise.all(

    rows.map(async (row) => ({

      source: "commentprotocol" as const,

      id: row.id,

      body: row.body,

      createdAt: row.createdAt.toISOString(),

      score: row.score,

      category: row.categoryTag,

      threadTitle: row.targetId,

      threadUrl: row.targetId.startsWith("http") ? new URL(row.targetId).pathname : row.targetId,

      author: await resolveAuthorDisplay(row.authorWallet, row.userId),

    })),

  );

}



export async function getCommentCountForTarget(appId: string, targetHash: string): Promise<number> {

  return prisma.protocolComment.count({

    where: { appId, targetHash, hidden: false },

  });

}



export async function getCommentCountsBatch(

  appId: string,

  targetHashes: string[],

): Promise<Record<string, number>> {

  if (targetHashes.length === 0) return {};

  const grouped = await prisma.protocolComment.groupBy({

    by: ["targetHash"],

    where: { appId, targetHash: { in: targetHashes }, hidden: false },

    _count: { _all: true },

  });

  const out: Record<string, number> = {};

  for (const g of grouped) {

    out[g.targetHash] = g._count._all;

  }

  return out;

}



function extractItemId(targetId: string): string {

  try {

    const parts = new URL(targetId).pathname.split("/").filter(Boolean);

    const idx = parts.indexOf("item");

    if (idx >= 0 && parts[idx + 1]) return parts[idx + 1];

  } catch {

    // fall through

  }

  return "";

}



export function parseCanonicalComment(body: unknown): CanonicalCommentV1 | null {

  if (typeof body !== "object" || body === null) return null;

  const c = body as Partial<CanonicalCommentV1>;

  if (

    c.protocol !== "comment-protocol" ||

    c.schema !== "comment.v1" ||

    typeof c.author !== "string" ||

    typeof c.signature !== "string"

  ) {

    return null;

  }

  return c as CanonicalCommentV1;

}



export { attachSignature };


