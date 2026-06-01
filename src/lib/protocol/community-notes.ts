import { prisma } from "@/lib/prisma";

export const NOTE_STATUSES = new Set(["pending", "helpful", "disputed", "rejected"]);
export const NOTE_VOTES = new Set(["helpful", "not_helpful"]);
export const HELPFUL_PROMOTE_WEIGHT = 50;

export async function voteCommunityNote(input: {
  noteId: string;
  userId: string;
  vote: "helpful" | "not_helpful";
  reputationWeight: number;
}) {
  const note = await prisma.protocolCommunityNote.findUnique({ where: { id: input.noteId } });
  if (!note) throw new Error("Note not found");
  if (note.status === "rejected") throw new Error("Note is rejected");

  await prisma.protocolCommunityNoteVote.upsert({
    where: { userId_noteId: { userId: input.userId, noteId: input.noteId } },
    create: {
      noteId: input.noteId,
      userId: input.userId,
      vote: input.vote,
      weight: input.reputationWeight,
    },
    update: { vote: input.vote, weight: input.reputationWeight },
  });

  if (input.vote === "helpful") {
    const agg = await prisma.protocolCommunityNoteVote.aggregate({
      where: { noteId: input.noteId, vote: "helpful" },
      _sum: { weight: true },
    });
    const total = agg._sum.weight ?? 0;
    if (total >= HELPFUL_PROMOTE_WEIGHT && note.status === "pending") {
      await prisma.protocolCommunityNote.update({
        where: { id: input.noteId },
        data: { status: "helpful" },
      });
    }
  }

  return prisma.protocolCommunityNote.findUnique({
    where: { id: input.noteId },
    include: { votes: { select: { vote: true, weight: true } } },
  });
}

export async function setCommunityNoteStatus(
  noteId: string,
  status: string,
  opts?: { force?: boolean },
) {
  if (!NOTE_STATUSES.has(status)) throw new Error("Invalid status");
  const note = await prisma.protocolCommunityNote.findUnique({ where: { id: noteId } });
  if (!note) throw new Error("Note not found");
  if (!opts?.force && status === "helpful" && note.status === "pending") {
    throw new Error("Use community vote or admin override");
  }
  return prisma.protocolCommunityNote.update({
    where: { id: noteId },
    data: { status },
  });
}
