import { Prisma } from "@prisma/client";
import { NextRequest, NextResponse } from "next/server";
import { requireProtocolAdmin } from "@/lib/protocol/admin-auth";
import { getAuthedDbUserWithMeta } from "@/lib/auth-user";
import {
  canonicalActionJson,
  isTimestampWithinWindow,
  noteHashForModeration,
  parseSignedModeration,
  verifySignedModeration,
} from "@/lib/protocol/canonical-action";
import { v1CorsPreflight, withV1Cors } from "@/lib/protocol/cors";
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
  return v1CorsPreflight(req);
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

  const rawSignedMod = payload.signedModeration;
  const signedMod =
    rawSignedMod !== undefined ? parseSignedModeration(rawSignedMod) : null;
  if (rawSignedMod !== undefined) {
    if (!signedMod) {
      return withV1Cors(
        NextResponse.json({ error: "Malformed signedModeration payload" }, { status: 400 }),
        origin,
      );
    }
    const authMeta = await getAuthedDbUserWithMeta(req.headers.get("authorization"));
    const allowedModKeys = new Set<string>();
    if (admin.walletAddress) allowedModKeys.add(admin.walletAddress);
    if (authMeta?.verifiedExtPubkey) allowedModKeys.add(authMeta.verifiedExtPubkey);
    if (
      !allowedModKeys.has(signedMod.moderator) ||
      signedMod.comment_id !== commentId ||
      signedMod.action !== action ||
      signedMod.note_hash !== noteHashForModeration(note) ||
      !isTimestampWithinWindow(signedMod.created_at) ||
      !verifySignedModeration(signedMod)
    ) {
      return withV1Cors(
        NextResponse.json({ error: "Invalid signedModeration signature, moderator key, or payload mismatch" }, { status: 400 }),
        origin,
      );
    }
    const replayMod = await prisma.protocolModerationAction.findFirst({
      where: { signature: signedMod.signature },
      select: { id: true },
    });
    if (replayMod) {
      return withV1Cors(
        NextResponse.json({ error: "Moderation signature already used" }, { status: 409 }),
        origin,
      );
    }
  }

  const modSignatureFields = signedMod
    ? {
        moderatorWallet: signedMod.moderator,
        signedPayloadJson: canonicalActionJson(signedMod),
        signature: signedMod.signature,
        commitmentStatus: "pending",
      }
    : { commitmentStatus: "legacy" };

  try {
    const outcome = await prisma.$transaction(async (tx) => {
      const existing = await tx.protocolComment.findUnique({
        where: { id: commentId },
        select: {
          id: true,
          commitmentStatus: true,
          commitTxSignature: true,
          protocolBatchId: true,
          authorDeletedAt: true,
        },
      });
      if (!existing) return { status: 404 as const, error: "Comment not found" };

      if (action === "unhide") {
        if (existing.authorDeletedAt) {
          return {
            status: 409 as const,
            error: "Author-deleted comments cannot be restored by moderation",
          };
        }
        const restoredStatus =
          existing.commitmentStatus === "hidden"
            ? existing.commitTxSignature || existing.protocolBatchId
              ? "committed"
              : "pending"
            : existing.commitmentStatus;
        const updated = await tx.protocolComment.updateMany({
          where: { id: commentId, authorDeletedAt: null },
          data: { hidden: false, commitmentStatus: restoredStatus },
        });
        if (updated.count === 0) {
          return {
            status: 409 as const,
            error: "Author-deleted comments cannot be restored by moderation",
          };
        }
      } else if (action === "hide") {
        await tx.protocolComment.update({
          where: { id: commentId },
          data: { hidden: true, commitmentStatus: "hidden" },
        });
      }

      await tx.protocolModerationAction.create({
        data: {
          commentId,
          adminDid: admin.privyDid,
          action,
          note: note ?? null,
          ...modSignatureFields,
        },
      });
      return { status: 200 as const };
    });

    if (outcome.status !== 200) {
      return withV1Cors(
        NextResponse.json({ error: outcome.error }, { status: outcome.status }),
        origin,
      );
    }

    return withV1Cors(NextResponse.json({ ok: true, signed: Boolean(signedMod) }), origin);
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2025") {
      return withV1Cors(NextResponse.json({ error: "Comment not found" }, { status: 404 }), origin);
    }
    throw err;
  }
}
