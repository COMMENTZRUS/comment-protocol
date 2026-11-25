import { NextRequest, NextResponse } from "next/server";
import { geocodeSearch } from "@/lib/geocode";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const rl = await checkRateLimit(`geocode:${getClientIp(req)}`, 30, 60);
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds);
  }

  const q = (req.nextUrl.searchParams.get("q") ?? "").trim();
  if (!q) {
    return NextResponse.json({ results: [] });
  }
  if (q.length > 200) {
    return NextResponse.json({ error: "Query too long" }, { status: 400 });
  }
  try {
    const results = await geocodeSearch(q);
    return NextResponse.json({ results });
  } catch {
    return NextResponse.json(
      { error: "Geocoding failed. Try again or paste lat,lng." },
      { status: 502 }
    );
  }
}
