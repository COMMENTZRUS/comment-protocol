import { NextRequest, NextResponse } from "next/server";
import { v1CorsHeaders, v1CorsPreflight, withV1Cors } from "@/lib/protocol/cors";
import {
  PayloadTooLargeError,
  readRequestTextWithLimit,
} from "@/lib/protocol/request-body";
import { getCommentCountsBatch } from "@/lib/protocol/service";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";

const MAX_TARGET_HASHES = 100;
const MAX_COUNTS_BODY_BYTES = 16 * 1024;

export async function OPTIONS(req: NextRequest) {
  return v1CorsPreflight(req);
}

export async function POST(req: NextRequest) {
  const origin = req.headers.get("origin");
  const rl = await checkRateLimit(`v1:threads:counts:${getClientIp(req)}`, 120, 60);
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds, v1CorsHeaders(origin));
  }

  let body: unknown;
  try {
    const rawText = await readRequestTextWithLimit(req, MAX_COUNTS_BODY_BYTES);
    body = JSON.parse(rawText);
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      return withV1Cors(
        NextResponse.json({ error: "Request body too large" }, { status: 413 }),
        origin,
      );
    }
    return withV1Cors(NextResponse.json({ error: "Invalid JSON" }, { status: 400 }), origin);
  }

  if (typeof body !== "object" || body === null) {
    return withV1Cors(NextResponse.json({ error: "Invalid request body" }, { status: 400 }), origin);
  }

  const appId =
    typeof (body as { appId?: unknown }).appId === "string"
      ? (body as { appId: string }).appId.trim()
      : "topnews";

  const rawTargetHashes = (body as { targetHashes?: unknown }).targetHashes;
  if (Array.isArray(rawTargetHashes) && rawTargetHashes.length > MAX_TARGET_HASHES) {
    return withV1Cors(
      NextResponse.json(
        { error: `At most ${MAX_TARGET_HASHES} targetHashes allowed per request` },
        { status: 400 },
      ),
      origin,
    );
  }

  const targetHashes = Array.isArray(rawTargetHashes)
    ? (rawTargetHashes
        .slice(0, MAX_TARGET_HASHES)
        .filter((h) => typeof h === "string" && /^[a-f0-9]{64}$/.test(h)) as string[])
    : [];

  const counts = await getCommentCountsBatch(appId, targetHashes);
  return withV1Cors(NextResponse.json({ appId, counts }), origin);
}
