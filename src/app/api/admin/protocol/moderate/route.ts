import { NextRequest, NextResponse } from "next/server";
import { getAuthedDbUser } from "@/lib/auth-user";
import { withV1Cors, v1CorsHeaders } from "@/lib/protocol/cors";
import { hideProtocolComment } from "@/lib/protocol/service";

function isAdmin(privyDid: string): boolean {
  const admins = (process.env.PROTOCOL_ADMIN_DIDS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return admins.includes(privyDid);
}

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: v1CorsHeaders(null) });
}

export async function POST(req: NextRequest) {
  const origin = req.headers.get("origin");
  const authed = await getAuthedDbUser(req.headers.get("authorization"));
  if (!authed || !isAdmin(authed.privyDid)) {
    return withV1Cors(NextResponse.json({ error: "Forbidden" }, { status: 403 }), origin);
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return withV1Cors(NextResponse.json({ error: "Invalid JSON" }, { status: 400 }), origin);
  }

  const commentId = String((body as { commentId?: unknown }).commentId ?? "");
  const action = String((body as { action?: unknown }).action ?? "hide");
  const note = typeof (body as { note?: unknown }).note === "string" ? (body as { note: string }).note : undefined;

  if (!commentId) {
    return withV1Cors(NextResponse.json({ error: "commentId required" }, { status: 400 }), origin);
  }

  await hideProtocolComment(commentId, authed.privyDid, action, note);
  return withV1Cors(NextResponse.json({ ok: true }), origin);
}
