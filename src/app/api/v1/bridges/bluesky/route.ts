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

const MAX_POST_URI_LENGTH = 512;
const AT_URI_RE = /^at:\/\/[a-zA-Z0-9._:%-]+\/[a-zA-Z0-9.-]+\/[a-zA-Z0-9._~:-]+$/;

function isValidBlueskyPostUri(raw: string): boolean {
  if (!raw || raw.length > MAX_POST_URI_LENGTH) return false;
  if (AT_URI_RE.test(raw)) return true;
  if (raw.startsWith("https://bsky.app/")) {
    try {
      const parsed = new URL(raw);
      return parsed.protocol === "https:" && parsed.hostname === "bsky.app" && parsed.pathname.length > 1;
    } catch {
      return false;
    }
  }
  return false;
}

export async function OPTIONS(req: NextRequest) {
  return new NextResponse(null, {
    status: 204,
    headers: v1CorsHeaders(req.headers.get("origin")),
  });
}

/** Map Bluesky post → protocol target; persists mapping for integrators. */
export async function POST(req: NextRequest) {
  const origin = req.headers.get("origin");
  const ip = getClientIp(req);
  const rl = await checkRateLimit(`v1:bridges:bluesky:${ip}`, 30, 60);
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds, v1CorsHeaders(origin));
  }

  const user = await getAuthedDbUser(req.headers.get("authorization"));
  if (!user) {
    return withV1Cors(NextResponse.json({ error: "Unauthorized" }, { status: 401 }), origin);
  }

  const body = (await req.json().catch(() => null)) as {
    postUri?: unknown;
    appId?: unknown;
  } | null;

  const externalId = typeof body?.postUri === "string" ? body.postUri.trim() : "";
  if (!isValidBlueskyPostUri(externalId)) {
    return withV1Cors(
      NextResponse.json(
        { error: "postUri must be a valid at:// URI or https://bsky.app/... URL (<= 512 chars)" },
        { status: 400 },
      ),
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

  const targetId = bridgeTargetId("bluesky", externalId);
  const hash = targetHash("url", targetId);

  try {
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
