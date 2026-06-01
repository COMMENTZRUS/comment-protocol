import { NextRequest, NextResponse } from "next/server";
import { withV1Cors, v1CorsHeaders } from "@/lib/protocol/cors";
import { targetHash, normalizeTargetId } from "@/lib/protocol/target";
import type { CommentTargetType } from "@/lib/protocol/constants";

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: v1CorsHeaders(null) });
}

/** Bridge stub — map Farcaster cast to protocol target (no auto-ingest yet). */
export async function POST(req: NextRequest) {
  const origin = req.headers.get("origin");
  const body = (await req.json().catch(() => null)) as {
    castHash?: string;
    appId?: string;
  } | null;

  if (!body?.castHash?.trim()) {
    return withV1Cors(NextResponse.json({ error: "castHash required" }, { status: 400 }), origin);
  }

  const castId = normalizeTargetId("url" as CommentTargetType, `farcaster:${body.castHash.trim()}`);
  const hash = targetHash("url", castId);

  return withV1Cors(
    NextResponse.json({
      bridge: "farcaster",
      status: "mapped",
      targetType: "url",
      targetId: castId,
      targetHash: hash,
      appId: body.appId?.trim() ?? "topnews",
      ingest: "not_implemented",
    }),
    origin,
  );
}
