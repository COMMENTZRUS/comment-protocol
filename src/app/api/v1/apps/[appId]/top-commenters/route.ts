import { NextRequest, NextResponse } from "next/server";
import { withV1Cors, v1CorsHeaders } from "@/lib/protocol/cors";
import { getTopCommenters } from "@/lib/protocol/top-commenters";

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: v1CorsHeaders(null) });
}

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ appId: string }> },
) {
  const origin = req.headers.get("origin");
  const { appId } = await context.params;
  const limit = Math.min(50, Math.max(1, Number(req.nextUrl.searchParams.get("limit") ?? 20)));
  const category = req.nextUrl.searchParams.get("category")?.trim() || null;

  const commenters = await getTopCommenters(appId, limit, category);
  return withV1Cors(NextResponse.json({ appId, commenters }), origin);
}
