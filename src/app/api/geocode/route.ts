import { NextRequest, NextResponse } from "next/server";
import { geocodeSearch } from "@/lib/geocode";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const q = req.nextUrl.searchParams.get("q") ?? "";
  if (!q.trim()) {
    return NextResponse.json({ results: [] });
  }
  try {
    const results = await geocodeSearch(q);
    return NextResponse.json({ results });
  } catch (e) {
    console.error(e);
    return NextResponse.json(
      { error: "Geocoding failed. Try again or paste lat,lng." },
      { status: 502 }
    );
  }
}
