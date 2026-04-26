import { NextRequest, NextResponse } from "next/server";
import { buildSkyViewDssUrl } from "@/lib/skyview-url";
import { simbadSearchMainId } from "@/lib/simbad-tap";
import { constellationOid, searchConstellations } from "@/lib/constellations";

export const dynamic = "force-dynamic";

type SearchResult = {
  simbadOid: string;
  mainId: string;
  raDeg: number;
  decDeg: number;
  otype: string;
  skyViewUrl: string;
};

const SEARCH_CACHE_TTL_MS = 5 * 60 * 1000;
const searchCache = new Map<string, { expiresAt: number; results: SearchResult[] }>();

function isStarLikeOtype(otype: string): boolean {
  // SIMBAD short object types use `*` for stars and star subtypes.
  return typeof otype === "string" && otype.includes("*");
}

export async function GET(req: NextRequest) {
  const q = (req.nextUrl.searchParams.get("q") ?? "").trim();
  if (q.length < 2) {
    return NextResponse.json({ results: [] });
  }
  const cacheKey = q.toLowerCase();
  const cached = searchCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return NextResponse.json({ results: cached.results });
  }
  try {
    const rows = await simbadSearchMainId(q);
    const starResults = rows
      .filter((r) => Number.isFinite(r.raDeg) && Number.isFinite(r.decDeg))
      .filter((r) => isStarLikeOtype(r.otype))
      .map((r) => ({
        simbadOid: r.simbadOid,
        mainId: r.mainId,
        raDeg: r.raDeg,
        decDeg: r.decDeg,
        otype: r.otype,
        skyViewUrl: buildSkyViewDssUrl(r.raDeg, r.decDeg),
      }));
    const constellationResults = searchConstellations(q).map((c) => ({
      simbadOid: constellationOid(c.slug),
      mainId: c.name,
      raDeg: c.raDeg,
      decDeg: c.decDeg,
      otype: "Constellation",
      skyViewUrl: buildSkyViewDssUrl(c.raDeg, c.decDeg),
    }));
    const results = [...constellationResults, ...starResults].slice(0, 30);
    searchCache.set(cacheKey, {
      expiresAt: Date.now() + SEARCH_CACHE_TTL_MS,
      results,
    });
    return NextResponse.json({ results });
  } catch (e) {
    const msg = e instanceof Error ? e.message : "SIMBAD error";
    return NextResponse.json({ error: msg }, { status: 502 });
  }
}
