import { NextRequest, NextResponse } from "next/server";
import { getAuthedDbUser } from "@/lib/auth-user";
import { prisma } from "@/lib/prisma";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";
import { withV1Cors, v1CorsHeaders } from "@/lib/protocol/cors";
import {
  BridgeMappingConflictError,
  bridgeTargetId,
  upsertBridgeMapping,
} from "@/lib/protocol/bridge-mapping";
import { targetHash } from "@/lib/protocol/target";
import {
  FARCASTER_CAST_HASH_RE,
  fetchFarcasterCastText,
} from "@/lib/protocol/farcaster-ingest";

export async function OPTIONS(req: NextRequest) {
  return new NextResponse(null, {
    status: 204,
    headers: v1CorsHeaders(req.headers.get("origin")),
  });
}

/** Map Farcaster cast → protocol target; optional text preview when NEYNAR_API_KEY set. */
export async function POST(req: NextRequest) {
  const origin = req.headers.get("origin");
  const ip = getClientIp(req);
  const rl = await checkRateLimit(`v1:bridges:farcaster:${ip}`, 30, 60);
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds, v1CorsHeaders(origin));
  }

  const user = await getAuthedDbUser(req.headers.get("authorization"));
  if (!user) {
    return withV1Cors(NextResponse.json({ error: "Unauthorized" }, { status: 401 }), origin);
  }

  const body = (await req.json().catch(() => null)) as {
    castHash?: unknown;
    appId?: unknown;
    fetchCast?: unknown;
  } | null;

  const externalId = typeof body?.castHash === "string" ? body.castHash.trim() : "";
  if (!FARCASTER_CAST_HASH_RE.test(externalId)) {
    return withV1Cors(
      NextResponse.json({ error: "Invalid castHash format" }, { status: 400 }),
      origin,
    );
  }

  const appId =
    typeof body?.appId === "string" && body.appId.trim() ? body.appId.trim() : "topnews";

  const app = await prisma.protocolApp.findUnique({
    where: { id: appId },
    select: { id: true },
  });
  if (!app) {
    return withV1Cors(NextResponse.json({ error: "Unknown appId" }, { status: 400 }), origin);
  }

  const targetId = bridgeTargetId("farcaster", externalId);
  const hash = targetHash("url", targetId);

  try {
    const mapping = await upsertBridgeMapping({
      bridge: "farcaster",
      externalId,
      appId,
      targetType: "url",
      targetId,
    });

    const castText =
      body?.fetchCast !== false ? await fetchFarcasterCastText(externalId) : null;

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
  } catch (err) {
    if (err instanceof BridgeMappingConflictError) {
      return withV1Cors(NextResponse.json({ error: err.message }, { status: 409 }), origin);
    }
    return withV1Cors(
      NextResponse.json({ error: "Bridge mapping failed" }, { status: 500 }),
      origin,
    );
  }
}
