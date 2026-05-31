import { NextRequest, NextResponse } from "next/server";
import { getAuthedDbUser } from "@/lib/auth-user";
import { withV1Cors, v1CorsHeaders } from "@/lib/protocol/cors";
import { getCommentCountsBatch } from "@/lib/protocol/service";

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: v1CorsHeaders(null) });
}

export async function POST(req: NextRequest) {
  const origin = req.headers.get("origin");
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return withV1Cors(NextResponse.json({ error: "Invalid JSON" }, { status: 400 }), origin);
  }

  const appId =
    typeof (body as { appId?: unknown }).appId === "string"
      ? (body as { appId: string }).appId.trim()
      : "topnews";
  const targetHashes = Array.isArray((body as { targetHashes?: unknown }).targetHashes)
    ? ((body as { targetHashes: unknown[] }).targetHashes.filter(
        (h) => typeof h === "string" && /^[a-f0-9]{64}$/.test(h),
      ) as string[])
    : [];

  await getAuthedDbUser(req.headers.get("authorization"));

  const counts = await getCommentCountsBatch(appId, targetHashes);
  return withV1Cors(NextResponse.json({ appId, counts }), origin);
}
