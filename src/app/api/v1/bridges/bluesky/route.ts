import { NextRequest, NextResponse } from "next/server";
import { withV1Cors, v1CorsHeaders } from "@/lib/protocol/cors";
import { targetHash, normalizeTargetId } from "@/lib/protocol/target";
import type { CommentTargetType } from "@/lib/protocol/constants";

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: v1CorsHeaders(null) });
}

/** Bridge stub — map Bluesky post AT URI to protocol target. */
export async function POST(req: NextRequest) {
  const origin = req.headers.get("origin");
  const body = (await req.json().catch(() => null)) as {
    atUri?: string;
    appId?: string;
  } | null;

  if (!body?.atUri?.trim()) {
    return withV1Cors(NextResponse.json({ error: "atUri required" }, { status: 400 }), origin);
  }

  const postId = normalizeTargetId("url" as CommentTargetType, `bluesky:${body.atUri.trim()}`);
  const hash = targetHash("url", postId);

  return withV1Cors(
    NextResponse.json({
      bridge: "bluesky",
      status: "mapped",
      targetType: "url",
      targetId: postId,
      targetHash: hash,
      appId: body.appId?.trim() ?? "topnews",
      ingest: "not_implemented",
    }),
    origin,
  );
}
