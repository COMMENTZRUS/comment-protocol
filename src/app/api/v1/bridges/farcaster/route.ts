import { NextRequest, NextResponse } from "next/server";
import { withV1Cors, v1CorsHeaders } from "@/lib/protocol/cors";
import { bridgeTargetId, upsertBridgeMapping } from "@/lib/protocol/bridge-mapping";
import { targetHash } from "@/lib/protocol/target";
import { fetchFarcasterCastText } from "@/lib/protocol/farcaster-ingest";

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: v1CorsHeaders(null) });
}

/** Map Farcaster cast → protocol target; optional text preview when NEYNAR_API_KEY set. */
export async function POST(req: NextRequest) {
  const origin = req.headers.get("origin");
  const body = (await req.json().catch(() => null)) as {
    castHash?: string;
    appId?: string;
    fetchCast?: boolean;
  } | null;

  if (!body?.castHash?.trim()) {
    return withV1Cors(NextResponse.json({ error: "castHash required" }, { status: 400 }), origin);
  }

  const appId = body.appId?.trim() ?? "topnews";
  const externalId = body.castHash.trim();
  const targetId = bridgeTargetId("farcaster", externalId);
  const hash = targetHash("url", targetId);

  const mapping = await upsertBridgeMapping({
    bridge: "farcaster",
    externalId,
    appId,
    targetType: "url",
    targetId,
  });

  const castText =
    body.fetchCast !== false ? await fetchFarcasterCastText(externalId) : null;

  return withV1Cors(
    NextResponse.json({
      bridge: "farcaster",
      status: "mapped",
      targetType: "url",
      targetId,
      targetHash: hash,
      appId,
      mappingId: mapping.id,
      castTextPreview: castText ? castText.slice(0, 280) : null,
      ingest: castText ? "preview_only" : "mapping_only",
      threadUrl: `/api/v1/thread/${hash}?appId=${encodeURIComponent(appId)}`,
    }),
    origin,
  );
}
