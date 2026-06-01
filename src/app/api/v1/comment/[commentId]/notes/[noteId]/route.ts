import { NextRequest, NextResponse } from "next/server";
import { getAuthedDbUser } from "@/lib/auth-user";
import { withV1Cors, v1CorsHeaders } from "@/lib/protocol/cors";
import {
  NOTE_VOTES,
  setCommunityNoteStatus,
  voteCommunityNote,
} from "@/lib/protocol/community-notes";
import { requireProtocolAdmin } from "@/lib/protocol/admin-auth";

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: v1CorsHeaders(null) });
}

/** LATENT — vote helpful / not helpful on a Community Note. */
export async function POST(
  req: NextRequest,
  context: { params: Promise<{ commentId: string; noteId: string }> },
) {
  const origin = req.headers.get("origin");
  const { noteId } = await context.params;
  const user = await getAuthedDbUser(req.headers.get("authorization"));
  if (!user) {
    return withV1Cors(NextResponse.json({ error: "Unauthorized" }, { status: 401 }), origin);
  }

  const body = (await req.json().catch(() => null)) as { vote?: string } | null;
  const vote = body?.vote?.trim();
  if (!vote || !NOTE_VOTES.has(vote)) {
    return withV1Cors(NextResponse.json({ error: "vote must be helpful or not_helpful" }, { status: 400 }), origin);
  }

  try {
    const note = await voteCommunityNote({
      noteId,
      userId: user.id,
      vote: vote as "helpful" | "not_helpful",
      reputationWeight: user.protocolReputationScore,
    });
    return withV1Cors(NextResponse.json({ note, latent: true }), origin);
  } catch (e) {
    const msg = e instanceof Error ? e.message : "Vote failed";
    return withV1Cors(NextResponse.json({ error: msg }, { status: 400 }), origin);
  }
}

/** LATENT — admin status override on Community Note. */
export async function PATCH(
  req: NextRequest,
  context: { params: Promise<{ commentId: string; noteId: string }> },
) {
  const origin = req.headers.get("origin");
  const { noteId } = await context.params;
  const admin = await requireProtocolAdmin(req.headers.get("authorization"));
  if (!admin) {
    return withV1Cors(NextResponse.json({ error: "Forbidden" }, { status: 403 }), origin);
  }

  const body = (await req.json().catch(() => null)) as { status?: string } | null;
  if (!body?.status?.trim()) {
    return withV1Cors(NextResponse.json({ error: "status required" }, { status: 400 }), origin);
  }

  try {
    const note = await setCommunityNoteStatus(noteId, body.status.trim(), { force: true });
    return withV1Cors(NextResponse.json({ note, latent: true }), origin);
  } catch (e) {
    const msg = e instanceof Error ? e.message : "Update failed";
    return withV1Cors(NextResponse.json({ error: msg }, { status: 400 }), origin);
  }
}
