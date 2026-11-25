import { NextRequest, NextResponse } from "next/server";
import { withV1Cors, v1CorsHeaders } from "@/lib/protocol/cors";
import { getRecentComments } from "@/lib/protocol/service";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";

export async function OPTIONS(req: NextRequest) {
  return new NextResponse(null, { status: 204, headers: v1CorsHeaders(req.headers.get("origin")) });
}

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ appId: string }> },
) {
  const origin = req.headers.get("origin");
  const ip = getClientIp(req);
  const rl = await checkRateLimit(`app-recent-comments:${ip}`, 60, 60);
  if (!rl.allowed) {
    return withV1Cors(rateLimitResponse(rl.retryAfterSeconds), origin);
  }

  const { appId } = await context.params;
  const category = req.nextUrl.searchParams.get("category");
  const rawPage = Number(req.nextUrl.searchParams.get("page") ?? "1");
  const rawLimit = Number(req.nextUrl.searchParams.get("limit") ?? "30");
  const sort = req.nextUrl.searchParams.get("sort")?.trim();

  const page = Number.isFinite(rawPage) ? Math.min(10_000, Math.max(1, Math.trunc(rawPage))) : 1;
  const limit = Number.isFinite(rawLimit) ? Math.min(100, Math.max(1, Math.trunc(rawLimit))) : 30;
  const normalizedSort = sort === "reputation" ? "reputation" : "newest";

  const comments = await getRecentComments({
    appId,
    category,
    page: page - 1,
    limit,
    sort: normalizedSort,
  });

  return withV1Cors(NextResponse.json({ appId, sort: normalizedSort, comments }), origin);
}
