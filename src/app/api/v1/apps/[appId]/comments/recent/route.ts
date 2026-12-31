import { NextRequest, NextResponse } from "next/server";
import { applyEdgeCacheHeaders } from "@/lib/api-helpers";
import { v1CorsPreflight, withV1Cors } from "@/lib/protocol/cors";
import { getRecentComments } from "@/lib/protocol/service";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";

export async function OPTIONS(req: NextRequest) {
  return v1CorsPreflight(req);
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
  const includeReplies = req.nextUrl.searchParams.get("includeReplies") === "true";
  const rawSince = req.nextUrl.searchParams.get("since")?.trim() || null;
  const rawUntil = req.nextUrl.searchParams.get("until")?.trim() || null;

  let since: Date | undefined;
  let until: Date | undefined;
  if (rawSince) {
    const parsed = new Date(rawSince);
    if (Number.isNaN(parsed.getTime())) {
      return withV1Cors(
        NextResponse.json({ error: "Invalid since ISO timestamp" }, { status: 400 }),
        origin,
      );
    }
    since = parsed;
  }
  if (rawUntil) {
    const parsed = new Date(rawUntil);
    if (Number.isNaN(parsed.getTime())) {
      return withV1Cors(
        NextResponse.json({ error: "Invalid until ISO timestamp" }, { status: 400 }),
        origin,
      );
    }
    until = parsed;
  }

  const page = Number.isFinite(rawPage) ? Math.min(10_000, Math.max(1, Math.trunc(rawPage))) : 1;
  const limit = Number.isFinite(rawLimit) ? Math.min(100, Math.max(1, Math.trunc(rawLimit))) : 30;
  const normalizedSort = sort === "reputation" ? "reputation" : "newest";

  const comments = await getRecentComments({
    appId,
    category,
    page,
    limit,
    sort: normalizedSort,
    includeReplies,
    since,
    until,
  });

  const res = withV1Cors(
    NextResponse.json({ appId, sort: normalizedSort, comments }),
    origin,
  );
  return applyEdgeCacheHeaders(
    res,
    req,
    "public, s-maxage=30, stale-while-revalidate=300",
    { branchesOnAuth: false },
  );
}
