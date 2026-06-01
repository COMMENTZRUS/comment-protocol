import { NextRequest, NextResponse } from "next/server";
import { withV1Cors, v1CorsHeaders } from "@/lib/protocol/cors";
import { targetHash } from "@/lib/protocol/target";
import type { CommentTargetType } from "@/lib/protocol/constants";
import { getTargetIntelligence } from "@/lib/protocol/intelligence";

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: v1CorsHeaders(null) });
}

export async function GET(req: NextRequest) {
  const origin = req.headers.get("origin");
  const url = req.nextUrl.searchParams.get("url")?.trim();
  const appId = req.nextUrl.searchParams.get("appId")?.trim() ?? "topnews";

  if (!url) {
    return withV1Cors(NextResponse.json({ error: "url query required" }, { status: 400 }), origin);
  }

  const hash = targetHash("url" as CommentTargetType, url);
  const intelligence = await getTargetIntelligence(appId, hash);

  return withV1Cors(
    NextResponse.json({
      url,
      humanVerifiedComments: intelligence.verifiedHumanCount,
      ...intelligence,
    }),
    origin,
  );
}
