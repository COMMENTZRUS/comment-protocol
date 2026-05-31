import { NextRequest, NextResponse } from "next/server";
import { withV1Cors, v1CorsHeaders } from "@/lib/protocol/cors";
import { getRecentComments } from "@/lib/protocol/service";

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: v1CorsHeaders(null) });
}

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ appId: string }> },
) {
  const origin = req.headers.get("origin");
  const { appId } = await context.params;
  const category = req.nextUrl.searchParams.get("category");
  const page = Number(req.nextUrl.searchParams.get("page") ?? "0");
  const limit = Number(req.nextUrl.searchParams.get("limit") ?? "30");

  const comments = await getRecentComments({
    appId,
    category,
    page: Number.isFinite(page) ? page : 0,
    limit: Number.isFinite(limit) ? limit : 30,
  });

  return withV1Cors(NextResponse.json({ appId, comments }), origin);
}
