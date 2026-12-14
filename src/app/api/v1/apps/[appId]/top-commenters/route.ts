import { NextRequest, NextResponse } from "next/server";
import { v1CorsPreflight, withV1Cors } from "@/lib/protocol/cors";
import { getTopCommenters } from "@/lib/protocol/top-commenters";

export async function OPTIONS(req: NextRequest) {
  return v1CorsPreflight(req);
}

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ appId: string }> },
) {
  const origin = req.headers.get("origin");
  const { appId } = await context.params;
  const rawLimit = Number(req.nextUrl.searchParams.get("limit") ?? "20");
  const limit = Number.isFinite(rawLimit)
    ? Math.min(100, Math.max(1, Math.trunc(rawLimit)))
    : 20;
  const category = req.nextUrl.searchParams.get("category")?.trim() || null;

  const commenters = await getTopCommenters(appId, limit, category);
  return withV1Cors(NextResponse.json({ appId, commenters }), origin);
}
