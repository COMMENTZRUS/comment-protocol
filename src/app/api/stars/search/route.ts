import { NextRequest, NextResponse } from "next/server";
import { buildSkyViewDssUrl } from "@/lib/skyview-url";
import { simbadSearchMainId } from "@/lib/simbad-tap";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const q = req.nextUrl.searchParams.get("q") ?? "";
  if (q.trim().length < 2) {
    return NextResponse.json({ results: [] });
  }
  try {
    const rows = await simbadSearchMainId(q);
    const results = rows.map((r) => ({
      simbadOid: r.simbadOid,
      mainId: r.mainId,
      raDeg: r.raDeg,
      decDeg: r.decDeg,
      otype: r.otype,
      skyViewUrl: buildSkyViewDssUrl(r.raDeg, r.decDeg),
    }));
    return NextResponse.json({ results });
  } catch {
    return NextResponse.json({
      results: [],
      error: "SIMBAD search is temporarily unavailable. Try another query in a moment.",
    });
  }
}
