import { prisma } from "@/lib/prisma";

export const NOTE_STATUSES = new Set(["pending", "proposed", "helpful", "disputed", "rejected"]);
export const NOTE_VOTES = new Set(["helpful", "not_helpful"]);
export const HELPFUL_PROMOTE_WEIGHT = 50;
export const MIN_DISTINCT_HELPFUL_VOTERS = 2;

export class CommunityNoteError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = "CommunityNoteError";
    this.status = status;
  }
}

const PUBLIC_NOTE_SELECT = {
  id: true,
  appId: true,
  targetCommentId: true,
  claimHash: true,
  noteBody: true,
  sources: true,
  authorWallet: true,
  reputationWeight: true,
  status: true,
  createdAt: true,
} as const;

export async function voteCommunityNote(input: {
  noteId: string;
  commentId?: string;
  userId: string;
  vote: "helpful" | "not_helpful";
  reputationWeight: number;
}) {
  // H-V4-31: Wrap vote upsert, consensus aggregation, and status transition atomically.
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`note-vote:${input.noteId}`}))`;

    const note = await tx.protocolCommunityNote.findUnique({
      where: { id: input.noteId },
      select: {
        id: true,
        targetCommentId: true,
        userId: true,
        status: true,
        comment: { select: { hidden: true } },
      },
    });
    if (!note || note.comment.hidden) {
      throw new CommunityNoteError("Note not found", 404);
    }
    if (input.commentId && note.targetCommentId !== input.commentId) {
      throw new CommunityNoteError("Note does not belong to this comment", 404);
    }
    if (note.status === "rejected") {
      throw new CommunityNoteError("Note is rejected", 400);
    }
    if (note.userId && note.userId === input.userId) {
      throw new CommunityNoteError("Cannot vote on your own community note", 403);
    }

    await tx.protocolCommunityNoteVote.upsert({
      where: { userId_noteId: { userId: input.userId, noteId: input.noteId } },
      create: {
        noteId: input.noteId,
        userId: input.userId,
        vote: input.vote,
        weight: input.reputationWeight,
      },
      update: { vote: input.vote, weight: input.reputationWeight },
    });

    const votes = await tx.protocolCommunityNoteVote.findMany({
      where: { noteId: input.noteId },
      select: { userId: true, vote: true, weight: true },
    });

    let helpfulWeight = 0;
    let notHelpfulWeight = 0;
    const helpfulVoters = new Set<string>();
    for (const v of votes) {
      if (v.vote === "helpful") {
        helpfulWeight += v.weight;
        helpfulVoters.add(v.userId);
      } else if (v.vote === "not_helpful") {
        notHelpfulWeight += v.weight;
      }
    }

    const netHelpfulWeight = helpfulWeight - notHelpfulWeight;
    const meetsConsensus =
      netHelpfulWeight >= HELPFUL_PROMOTE_WEIGHT &&
      helpfulVoters.size >= MIN_DISTINCT_HELPFUL_VOTERS;

    if (meetsConsensus && (note.status === "pending" || note.status === "proposed")) {
      await tx.protocolCommunityNote.update({
        where: { id: input.noteId },
        data: { status: "helpful" },
      });
    } else if (!meetsConsensus && note.status === "helpful") {
      await tx.protocolCommunityNote.update({
        where: { id: input.noteId },
        data: { status: "proposed" },
      });
    }

    return tx.protocolCommunityNote.findUnique({
      where: { id: input.noteId },
      select: {
        ...PUBLIC_NOTE_SELECT,
        votes: { select: { vote: true, weight: true } },
      },
    });
  });
}

export async function setCommunityNoteStatus(
  noteId: string,
  status: string,
  opts?: { force?: boolean; commentId?: string },
) {
  if (!NOTE_STATUSES.has(status)) throw new CommunityNoteError("Invalid status", 400);
  const note = await prisma.protocolCommunityNote.findUnique({
    where: { id: noteId },
    select: { id: true, targetCommentId: true, status: true },
  });
  if (!note) throw new CommunityNoteError("Note not found", 404);
  if (opts?.commentId && note.targetCommentId !== opts.commentId) {
    throw new CommunityNoteError("Note does not belong to this comment", 404);
  }
  if (!opts?.force && status === "helpful" && (note.status === "pending" || note.status === "proposed")) {
    throw new CommunityNoteError("Use community vote or admin override", 400);
  }
  return prisma.protocolCommunityNote.update({
    where: { id: noteId },
    data: { status },
    select: PUBLIC_NOTE_SELECT,
  });
}
