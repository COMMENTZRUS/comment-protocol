import { NextRequest, NextResponse } from "next/server";
import { getAuthedDbUser } from "@/lib/auth-user";
import { withV1Cors, v1CorsHeaders } from "@/lib/protocol/cors";
import {
  CommunityNoteError,
  NOTE_VOTES,
  setCommunityNoteStatus,
  voteCommunityNote,
} from "@/lib/protocol/community-notes";
import { requireProtocolAdmin } from "@/lib/protocol/admin-auth";

export async function OPTIONS(req: NextRequest) {
  return new NextResponse(null, {
    status: 204,
    headers: v1CorsHeaders(req.headers.get("origin")),
  });
}

/** LATENT — vote helpful / not helpful on a Community Note. */
export async function POST(
  req: NextRequest,
  context: { params: Promise<{ commentId: string; noteId: string }> },
) {
  const origin = req.headers.get("origin");
  const { commentId, noteId } = await context.params;
  const user = await getAuthedDbUser(req.headers.get("authorization"));
  if (!user) {
    return withV1Cors(NextResponse.json({ error: "Unauthorized" }, { status: 401 }), origin);
  }

  const body = (await req.json().catch(() => null)) as { vote?: string } | null;
  const vote = typeof body?.vote === "string" ? body.vote.trim() : "";
  if (!vote || !NOTE_VOTES.has(vote)) {
    return withV1Cors(
      NextResponse.json({ error: "vote must be helpful or not_helpful" }, { status: 400 }),
      origin,
    );
  }

  try {
    const note = await voteCommunityNote({
      noteId,
      commentId,
      userId: user.id,
      vote: vote as "helpful" | "not_helpful",
      reputationWeight: user.protocolReputationScore,
    });
    return withV1Cors(NextResponse.json({ note, latent: true }), origin);
  } catch (e) {
    if (e instanceof CommunityNoteError) {
      return withV1Cors(NextResponse.json({ error: e.message }, { status: e.status }), origin);
    }
    return withV1Cors(NextResponse.json({ error: "Vote failed" }, { status: 500 }), origin);
  }
}

/** LATENT — admin status override on Community Note. */
export async function PATCH(
  req: NextRequest,
  context: { params: Promise<{ commentId: string; noteId: string }> },
) {
  const origin = req.headers.get("origin");
  const { commentId, noteId } = await context.params;
  const admin = await requireProtocolAdmin(req.headers.get("authorization"));
  if (!admin) {
    return withV1Cors(NextResponse.json({ error: "Forbidden" }, { status: 403 }), origin);
  }

  const body = (await req.json().catch(() => null)) as { status?: string } | null;
  const status = typeof body?.status === "string" ? body.status.trim() : "";
  if (!status) {
    return withV1Cors(NextResponse.json({ error: "status required" }, { status: 400 }), origin);
  }

  try {
    const note = await setCommunityNoteStatus(noteId, status, { force: true, commentId });
    return withV1Cors(NextResponse.json({ note, latent: true }), origin);
  } catch (e) {
    if (e instanceof CommunityNoteError) {
      return withV1Cors(NextResponse.json({ error: e.message }, { status: e.status }), origin);
    }
    return withV1Cors(NextResponse.json({ error: "Update failed" }, { status: 500 }), origin);
  }
}
