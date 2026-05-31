import { NextRequest, NextResponse } from "next/server";
import { getAuthedDbUser } from "@/lib/auth-user";
import { withV1Cors, v1CorsHeaders } from "@/lib/protocol/cors";
import { reportProtocolComment } from "@/lib/protocol/service";

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: v1CorsHeaders(null) });
}

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ commentId: string }> },
) {
  const origin = req.headers.get("origin");
  const { commentId } = await context.params;

  const authed = await getAuthedDbUser(req.headers.get("authorization"));
  if (!authed) {
    return withV1Cors(NextResponse.json({ error: "Unauthorized" }, { status: 401 }), origin);
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return withV1Cors(NextResponse.json({ error: "Invalid JSON" }, { status: 400 }), origin);
  }

  const reasonCode = Number((body as { reasonCode?: unknown }).reasonCode ?? 0);

  try {
    await reportProtocolComment(commentId, authed.id, reasonCode);
    return withV1Cors(NextResponse.json({ ok: true }), origin);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Report failed";
    return withV1Cors(NextResponse.json({ error: message }, { status: 400 }), origin);
  }
}
