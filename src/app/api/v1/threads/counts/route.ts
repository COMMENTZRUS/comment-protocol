import { NextRequest, NextResponse } from "next/server";
import { withV1Cors, v1CorsHeaders } from "@/lib/protocol/cors";
import { getCommentCountsBatch } from "@/lib/protocol/service";

const MAX_TARGET_HASHES = 100;

export async function OPTIONS(req: NextRequest) {
  return new NextResponse(null, {
    status: 204,
    headers: v1CorsHeaders(req.headers.get("origin")),
  });
}

export async function POST(req: NextRequest) {
  const origin = req.headers.get("origin");
  let body: unknown;
  try {
    body = await req.json();
  } catch {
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
