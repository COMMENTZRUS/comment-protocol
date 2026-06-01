import { NextRequest, NextResponse } from "next/server";
import { withV1Cors, v1CorsHeaders } from "@/lib/protocol/cors";
import { getAppAnalytics } from "@/lib/protocol/analytics";

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: v1CorsHeaders(null) });
}

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ appId: string }> },
) {
  const origin = req.headers.get("origin");
  const { appId } = await context.params;
  const days = Number(req.nextUrl.searchParams.get("days") ?? "30");

  const analytics = await getAppAnalytics(appId, Number.isFinite(days) ? days : 30);
  return withV1Cors(NextResponse.json(analytics), origin);
}
