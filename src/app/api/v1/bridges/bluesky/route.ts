import { NextRequest, NextResponse } from "next/server";
import { withV1Cors, v1CorsHeaders } from "@/lib/protocol/cors";
import { bridgeTargetId, upsertBridgeMapping } from "@/lib/protocol/bridge-mapping";
import { targetHash } from "@/lib/protocol/target";

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: v1CorsHeaders(null) });
}

/** Map Bluesky post → protocol target; persists mapping for integrators. */
export async function POST(req: NextRequest) {
  const origin = req.headers.get("origin");
  const body = (await req.json().catch(() => null)) as {
    postUri?: string;
    appId?: string;
  } | null;

  if (!body?.postUri?.trim()) {
    return withV1Cors(NextResponse.json({ error: "postUri required" }, { status: 400 }), origin);
  }

  const appId = body.appId?.trim() ?? "topnews";
  const externalId = body.postUri.trim();
  const targetId = bridgeTargetId("bluesky", externalId);
  const hash = targetHash("url", targetId);

  const mapping = await upsertBridgeMapping({
    bridge: "bluesky",
    externalId,
    appId,
    targetType: "url",
    targetId,
  });

  return withV1Cors(
    NextResponse.json({
      bridge: "bluesky",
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
