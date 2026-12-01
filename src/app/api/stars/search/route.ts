import { NextRequest, NextResponse } from "next/server";
import { buildSkyViewProxyUrl } from "@/lib/skyview-url";
import { simbadSearchMainId, type SimbadStarRow } from "@/lib/simbad-tap";
import { constellationOid, searchConstellations } from "@/lib/constellations";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";

type SearchResult = {
  simbadOid: string;
  mainId: string;
  displayName: string;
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

function isStarLikeObject(row: SimbadStarRow): boolean {
  const otype = row.otype ?? "";
  if (otype.includes("*")) return true;
  if (/^(?:LP\??|LPV|Psr|Nova|SN|WR|Cep|Mira|RR|BYDra|RSCVn)/i.test(otype)) {
    return true;
  }
  // Bayer / variable star main IDs (e.g. "* alf Tau" for Aldebaran with otype "LP?").
  if (row.mainId.startsWith("* ") || row.mainId.startsWith("V* ")) return true;
  return false;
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

  const constellationResults: SearchResult[] = searchConstellations(q).map(
    (c) => ({
      simbadOid: constellationOid(c.slug),
      mainId: c.name,
      displayName: c.name,
      raDeg: c.raDeg,
      decDeg: c.decDeg,
      otype: "Constellation",
      skyViewUrl: buildSkyViewProxyUrl(c.raDeg, c.decDeg, { sizeDeg: 12 }),
    })
  );

  try {
    const rows = await simbadSearchMainId(q);
    const starResults: SearchResult[] = rows
      .filter((r) => Number.isFinite(r.raDeg) && Number.isFinite(r.decDeg))
      .filter((r) => isStarLikeObject(r))
      .map((r) => ({
        simbadOid: r.simbadOid,
        mainId: r.mainId,
        displayName: r.commonName || r.mainId,
        raDeg: r.raDeg,
        decDeg: r.decDeg,
        otype: r.otype,
        skyViewUrl: buildSkyViewProxyUrl(r.raDeg, r.decDeg),
      }));

    const results = [...constellationResults, ...starResults].slice(0, 30);
    setCachedSearch(cacheKey, results);
    return NextResponse.json({ results });
  } catch {
    if (constellationResults.length > 0) {
      return NextResponse.json({ results: constellationResults });
    }
    return NextResponse.json(
      { error: "SIMBAD search temporarily unavailable" },
      { status: 502 }
    );
  }
}
