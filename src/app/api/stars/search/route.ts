import { NextRequest, NextResponse } from "next/server";
import { buildSkyViewDssUrl } from "@/lib/skyview-url";
import { simbadSearchMainId } from "@/lib/simbad-tap";
import { constellationOid, searchConstellations } from "@/lib/constellations";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";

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
const SEARCH_CACHE_MAX_ENTRIES = 500;
const searchCache = new Map<string, { expiresAt: number; results: SearchResult[] }>();

function getCachedSearch(key: string): SearchResult[] | null {
  const entry = searchCache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    searchCache.delete(key);
    return null;
  }
  return entry.results;
}

function setCachedSearch(key: string, results: SearchResult[]): void {
  const now = Date.now();
  if (searchCache.size >= SEARCH_CACHE_MAX_ENTRIES) {
    for (const [k, v] of searchCache) {
      if (v.expiresAt <= now) {
        searchCache.delete(k);
      }
    }
    while (searchCache.size >= SEARCH_CACHE_MAX_ENTRIES) {
      const oldestKey = searchCache.keys().next().value;
      if (oldestKey === undefined) break;
      searchCache.delete(oldestKey);
    }
  }
  searchCache.set(key, {
    expiresAt: now + SEARCH_CACHE_TTL_MS,
    results,
  });
}

function isStarLikeOtype(otype: string): boolean {
  // SIMBAD short object types use `*` for stars and star subtypes.
  return typeof otype === "string" && otype.includes("*");
}

export async function GET(req: NextRequest) {
  const rl = await checkRateLimit(`stars:search:${getClientIp(req)}`, 30, 60);
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds);
  }

  const q = (req.nextUrl.searchParams.get("q") ?? "").trim();
  if (q.length < 2) {
    return NextResponse.json({ results: [] });
  }
  if (q.length > 100) {
    return NextResponse.json({ error: "Query too long" }, { status: 400 });
  }
  const cacheKey = q.toLowerCase();
  const cached = getCachedSearch(cacheKey);
  if (cached) {
    return NextResponse.json({ results: cached });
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
    setCachedSearch(cacheKey, results);
    return NextResponse.json({ results });
  } catch {
    return NextResponse.json(
      { error: "SIMBAD search temporarily unavailable" },
      { status: 502 }
    );
  }
}
