import { NextRequest, NextResponse } from "next/server";
import { v1CorsPreflight, withV1Cors } from "@/lib/protocol/cors";
import { getAppAnalytics } from "@/lib/protocol/analytics";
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
  const rl = await checkRateLimit(`app-analytics:${ip}`, 30, 60);
  if (!rl.allowed) {
    return withV1Cors(rateLimitResponse(rl.retryAfterSeconds), origin);
  }

  const { appId } = await context.params;
  const rawDays = Number(req.nextUrl.searchParams.get("days") ?? "30");
  const days = Number.isFinite(rawDays) ? Math.min(365, Math.max(1, Math.trunc(rawDays))) : 30;

  const analytics = await getAppAnalytics(appId, days);
  return withV1Cors(NextResponse.json(analytics), origin);
}
