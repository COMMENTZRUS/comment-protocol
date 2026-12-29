import { NextRequest, NextResponse } from "next/server";
import { applyEdgeCacheHeaders } from "@/lib/api-helpers";
import { v1CorsHeaders, v1CorsPreflight, withV1Cors } from "@/lib/protocol/cors";
import { epochDateToYyyymmdd } from "@/lib/protocol/reputation-leaf";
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

  const rawEpoch = req.nextUrl.searchParams.get("epochDate")?.trim() || "";
  if (rawEpoch) {
    try {
      epochDateToYyyymmdd(rawEpoch);
    } catch {
      return withV1Cors(
        NextResponse.json(
          { error: "Invalid epochDate parameter (expected YYYY-MM-DD)" },
          { status: 400 },
        ),
        origin,
      );
    }
  }

  const snapshot = await getLatestReputationSnapshot(rawEpoch || undefined);
  if (!snapshot) {
    const res = NextResponse.json(
      { error: "No reputation snapshot anchored yet", snapshot: null },
      { status: 404 },
    );
    res.headers.set("Cache-Control", "no-store");
    return withV1Cors(res, origin);
  }

  const cacheControl =
    snapshot.status === "anchored"
      ? "public, max-age=60, s-maxage=300, stale-while-revalidate=3600"
      : "no-store";

  return applyEdgeCacheHeaders(
    NextResponse.json({ ...snapshot, snapshot }),
    req,
    cacheControl,
    { branchesOnAuth: false },
  );
}
