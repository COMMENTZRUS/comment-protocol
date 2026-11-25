import { NextRequest, NextResponse } from "next/server";
import { withV1Cors, v1CorsHeaders } from "@/lib/protocol/cors";
import { getHelpfulNotesForTarget } from "@/lib/protocol/target-notes";

export async function OPTIONS(req: NextRequest) {
  return new NextResponse(null, {
    status: 204,
    headers: v1CorsHeaders(req.headers.get("origin")),
  });
}

/** Trust read API — helpful Community Notes on a target (no moderation UI). */
export async function GET(
  req: NextRequest,
  context: { params: Promise<{ targetHash: string }> },
) {
  const origin = req.headers.get("origin");
  const { targetHash } = await context.params;
  const appId = req.nextUrl.searchParams.get("appId")?.trim() ?? "topnews";

  if (!/^[a-f0-9]{64}$/.test(targetHash)) {
    return withV1Cors(NextResponse.json({ error: "Invalid targetHash" }, { status: 400 }), origin);
  }

  const notes = await getHelpfulNotesForTarget(appId, targetHash);
  return withV1Cors(
    NextResponse.json({
      appId,
      targetHash,
      notes: notes.map((n) => ({
        ...n,
        createdAt: n.createdAt.toISOString(),
        latent: true,
      })),
    }),
    origin,
  );
}
