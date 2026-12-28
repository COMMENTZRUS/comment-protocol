import { NextRequest, NextResponse } from "next/server";
import { v1CorsHeaders, v1CorsPreflight, withV1Cors } from "@/lib/protocol/cors";
import { getLatestReputationSnapshot } from "@/lib/protocol/reputation-snapshot";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";

export async function OPTIONS(req: NextRequest) {
  return v1CorsPreflight(req);
}

export async function GET(req: NextRequest) {
  const origin = req.headers.get("origin");
  const rl = await checkRateLimit(
    `v1:reputation:snapshots:latest:${getClientIp(req)}`,
    60,
    60,
  );
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds, v1CorsHeaders(origin));
  }

  const snapshot = await getLatestReputationSnapshot();
  if (!snapshot) {
    return withV1Cors(
      NextResponse.json(
        { error: "No reputation snapshot anchored yet", snapshot: null },
        { status: 404 },
      ),
      origin,
    );
  }

  return withV1Cors(
    NextResponse.json(
      { ...snapshot, snapshot },
      {
        headers: {
          "Cache-Control": "public, max-age=60, s-maxage=300, stale-while-revalidate=3600",
        },
      },
    ),
    origin,
  );
}
