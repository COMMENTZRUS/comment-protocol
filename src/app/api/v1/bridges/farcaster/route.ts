import { NextRequest, NextResponse } from "next/server";
import { withV1Cors, v1CorsHeaders } from "@/lib/protocol/cors";
import { bridgeTargetId, upsertBridgeMapping } from "@/lib/protocol/bridge-mapping";
import { targetHash } from "@/lib/protocol/target";

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: v1CorsHeaders(null) });
}

/** Map Farcaster cast → protocol target; persists mapping for integrators. */
export async function POST(req: NextRequest) {
  const origin = req.headers.get("origin");
  const body = (await req.json().catch(() => null)) as {
    castHash?: string;
    appId?: string;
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

  return withV1Cors(
    NextResponse.json({
      bridge: "farcaster",
      status: "mapped",
      targetType: "url",
      targetId,
      targetHash: hash,
      appId,
      mappingId: mapping.id,
      ingest: "not_implemented",
    }),
    origin,
  );
}
