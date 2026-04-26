import { NextRequest, NextResponse } from "next/server";
import { buildSkyViewDssUrl } from "@/lib/skyview-url";
import { simbadSearchMainId } from "@/lib/simbad-tap";

export const dynamic = "force-dynamic";
const SEARCH_CACHE_TTL_MS = 45_000;
const searchCache = new Map<string, { expiresAt: number; results: unknown[] }>();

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
<<<<<<< HEAD
  const q = req.nextUrl.searchParams.get("q") ?? "";
  const qt = q.trim();
  if (qt.length < 2) {
    return NextResponse.json({ results: [] });
  }
  const cacheKey = qt.toLowerCase();
  const now = Date.now();
  const cached = searchCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return NextResponse.json({ results: cached.results });
  }

  try {
    const rows = await simbadSearchMainId(qt);
    const results = rows.map((r) => ({
      simbadOid: r.simbadOid,
      mainId: r.mainId,
      raDeg: r.raDeg,
      decDeg: r.decDeg,
      otype: r.otype,
      skyViewUrl: buildSkyViewDssUrl(r.raDeg, r.decDeg),
    }));
    searchCache.set(cacheKey, { expiresAt: now + SEARCH_CACHE_TTL_MS, results });
=======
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
    const results = rows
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
    searchCache.set(cacheKey, {
      expiresAt: Date.now() + SEARCH_CACHE_TTL_MS,
      results,
    });
>>>>>>> 80eb3cb (feat(stars): fast stars-only search with image-capable results)
    return NextResponse.json({ results });
  } catch {
    return NextResponse.json({
      results: [],
      error: "SIMBAD search is temporarily unavailable. Try another query in a moment.",
    });
  }
}
