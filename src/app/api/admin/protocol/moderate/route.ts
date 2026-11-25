import { Prisma } from "@prisma/client";
import { NextRequest, NextResponse } from "next/server";
import { requireProtocolAdmin } from "@/lib/protocol/admin-auth";
import { withV1Cors, v1CorsHeaders } from "@/lib/protocol/cors";
import { prisma } from "@/lib/prisma";

const MAX_NOTE_LENGTH = 1000;
type ModerationAction = "hide" | "unhide" | "warn";

function parseModerationAction(raw: unknown): ModerationAction | null {
  if (raw === undefined) return "hide";
  if (typeof raw !== "string") return null;
  const normalized = raw.trim();
  if (normalized === "hide" || normalized === "unhide" || normalized === "warn") {
    return normalized;
  }
  return null;
}

export async function OPTIONS(req: NextRequest) {
  return new NextResponse(null, { status: 204, headers: v1CorsHeaders(req.headers.get("origin")) });
}

export async function POST(req: NextRequest) {
  const origin = req.headers.get("origin");
  const admin = await requireProtocolAdmin(req.headers.get("authorization"));
  if (!admin) {
    return withV1Cors(NextResponse.json({ error: "Forbidden" }, { status: 403 }), origin);
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return withV1Cors(NextResponse.json({ error: "Invalid JSON" }, { status: 400 }), origin);
  }

  const payload = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const commentId = typeof payload.commentId === "string" ? payload.commentId.trim() : "";
  if (!commentId) {
    return withV1Cors(NextResponse.json({ error: "commentId required" }, { status: 400 }), origin);
  }

  const action = parseModerationAction(payload.action);
  if (!action) {
    return withV1Cors(
      NextResponse.json({ error: "Invalid action; must be hide, unhide, or warn" }, { status: 400 }),
      origin,
    );
  }

  if (payload.note !== undefined && typeof payload.note !== "string") {
    return withV1Cors(NextResponse.json({ error: "note must be a string" }, { status: 400 }), origin);
  }
  const note = typeof payload.note === "string" ? payload.note.trim() : undefined;
  if (note && note.length > MAX_NOTE_LENGTH) {
    return withV1Cors(
      NextResponse.json({ error: `note must be at most ${MAX_NOTE_LENGTH} characters` }, { status: 400 }),
      origin,
    );
  }

  try {
    const existing = await prisma.protocolComment.findUnique({
      where: { id: commentId },
      select: {
        id: true,
        commitmentStatus: true,
        commitTxSignature: true,
        protocolBatchId: true,
      },
    });
    if (!existing) {
      return withV1Cors(NextResponse.json({ error: "Comment not found" }, { status: 404 }), origin);
    }

    if (action === "hide") {
      await prisma.$transaction([
        prisma.protocolComment.update({
          where: { id: commentId },
          data: { hidden: true, commitmentStatus: "hidden" },
        }),
        prisma.protocolModerationAction.create({
          data: { commentId, adminDid: admin.privyDid, action, note: note ?? null },
        }),
      ]);
    } else if (action === "unhide") {
      const restoredStatus =
        existing.commitmentStatus === "hidden"
          ? existing.commitTxSignature || existing.protocolBatchId
            ? "committed"
            : "pending"
          : existing.commitmentStatus;
      await prisma.$transaction([
        prisma.protocolComment.update({
          where: { id: commentId },
          data: { hidden: false, commitmentStatus: restoredStatus },
        }),
        prisma.protocolModerationAction.create({
          data: { commentId, adminDid: admin.privyDid, action, note: note ?? null },
        }),
      ]);
    } else {
      await prisma.protocolModerationAction.create({
        data: { commentId, adminDid: admin.privyDid, action, note: note ?? null },
      });
    }

    return withV1Cors(NextResponse.json({ ok: true }), origin);
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2025") {
      return withV1Cors(NextResponse.json({ error: "Comment not found" }, { status: 404 }), origin);
    }
    throw err;
  }
}
