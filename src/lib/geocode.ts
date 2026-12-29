import { createHash } from "node:crypto";
import {
  formatPlaceKey,
  roundCoord,
  tryParseCoordinatePair,
} from "@/lib/place-key";
import { getRedis } from "@/lib/redis";

export type GeocodeHit = {
  lat: number;
  lng: number;
  label: string;
  placeKey: string;
};

type NominatimItem = {
  lat: string;
  lon: string;
  display_name: string;
};

const POSITIVE_TTL_SEC = 24 * 60 * 60; // 24 hours
const NEGATIVE_TTL_SEC = 60 * 60; // 1 hour
const MAX_MEMORY_CACHE_ENTRIES = 1_000;

type GeocodeCacheEntry = {
  hits: GeocodeHit[];
  expiresAt: number;
};

const geocodeMemoryCache = new Map<string, GeocodeCacheEntry>();

function buildGeocodeCacheKey(trimmed: string): string {
  const normalized = trimmed.toLowerCase().replace(/\s+/g, " ");
  const digest = createHash("sha256").update(normalized, "utf8").digest("hex").slice(0, 32);
  return `geocode:v1:${digest}`;
}

async function getCachedGeocode(cacheKey: string): Promise<GeocodeHit[] | null> {
  const now = Date.now();
  const memHit = geocodeMemoryCache.get(cacheKey);
  if (memHit) {
    if (memHit.expiresAt > now) {
      return memHit.hits;
    }
    geocodeMemoryCache.delete(cacheKey);
  }

  const redis = getRedis();
  if (!redis) return null;
  try {
    const raw = await redis.get(cacheKey);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as GeocodeHit[];
    if (!Array.isArray(parsed)) return null;
    const redisTtlMs = (parsed.length > 0 ? POSITIVE_TTL_SEC : NEGATIVE_TTL_SEC) * 1000;
    const l1HydrationTtlMs = Math.min(60_000, Math.floor(redisTtlMs / 4));
    setMemoryCache(cacheKey, parsed, l1HydrationTtlMs);
    return parsed;
  } catch {
    return null;
  }
}

function setMemoryCache(cacheKey: string, hits: GeocodeHit[], ttlMs: number): void {
  const now = Date.now();
  if (geocodeMemoryCache.size >= MAX_MEMORY_CACHE_ENTRIES) {
    for (const [k, v] of geocodeMemoryCache) {
      if (v.expiresAt <= now) geocodeMemoryCache.delete(k);
    }
    while (geocodeMemoryCache.size >= MAX_MEMORY_CACHE_ENTRIES) {
      const oldest = geocodeMemoryCache.keys().next().value;
      if (oldest === undefined) break;
      geocodeMemoryCache.delete(oldest);
    }
  }
  geocodeMemoryCache.delete(cacheKey);
  geocodeMemoryCache.set(cacheKey, { hits, expiresAt: now + ttlMs });
}

async function setCachedGeocode(cacheKey: string, hits: GeocodeHit[]): Promise<void> {
  const ttlSec = hits.length > 0 ? POSITIVE_TTL_SEC : NEGATIVE_TTL_SEC;
  setMemoryCache(cacheKey, hits, ttlSec * 1000);
  const redis = getRedis();
  if (!redis) return;
  try {
    await redis.set(cacheKey, JSON.stringify(hits), "EX", ttlSec);
  } catch {
    /* optional cache */
  }
}

function nominatimUserAgent() {
  return (
    process.env.NOMINATIM_USER_AGENT?.trim() ||
    "CommentProtocol/1.0 (https://github.com/comment-protocol; dev)"
  );
}

/**
 * H-V4-11: Server-only Geocoding API key. Never fall back to client-exposed
 * `NEXT_PUBLIC_GOOGLE_MAPS_API_KEY` (which should remain Referer-restricted).
 */
function googleGeocodingKey(): string {
  return (
    process.env.GOOGLE_MAPS_SERVER_API_KEY?.trim() ||
    process.env.GOOGLE_GEOCODING_API_KEY?.trim() ||
    process.env.GOOGLE_MAPS_API_KEY?.trim() ||
    ""
  );
}

async function geocodeGoogle(trimmed: string): Promise<GeocodeHit[] | null> {
  const key = googleGeocodingKey();
  if (!key) return null;

  const url = new URL("https://maps.googleapis.com/maps/api/geocode/json");
  url.searchParams.set("address", trimmed);
  url.searchParams.set("key", key);

  const res = await fetch(url.toString(), {
    next: { revalidate: 0 },
    signal: AbortSignal.timeout(8_000),
  });
  if (!res.ok) throw new Error(`Google Geocoding HTTP ${res.status}`);

  const data = (await res.json()) as {
    status: string;
    results?: {
      formatted_address: string;
      geometry: { location: { lat: number; lng: number } };
    }[];
  };

  if (data.status === "ZERO_RESULTS") return [];
  if (data.status !== "OK" || !Array.isArray(data.results)) {
    throw new Error(`Google Geocoding: ${data.status}`);
  }

  return data.results.map((r) => {
    const lat = roundCoord(r.geometry.location.lat);
    const lng = roundCoord(r.geometry.location.lng);
    return {
      lat,
      lng,
      label: r.formatted_address,
      placeKey: formatPlaceKey(lat, lng),
    };
  });
}

export async function geocodeSearch(query: string): Promise<GeocodeHit[]> {
  const trimmed = query.trim();
  if (!trimmed) return [];

  const coords = tryParseCoordinatePair(trimmed);
  if (coords) {
    const lat = roundCoord(coords.lat);
    const lng = roundCoord(coords.lng);
    return [
      {
        lat,
        lng,
        label: `${lat}, ${lng}`,
        placeKey: formatPlaceKey(lat, lng),
      },
    ];
  }

  const cacheKey = buildGeocodeCacheKey(trimmed);
  const cached = await getCachedGeocode(cacheKey);
  if (cached !== null) {
    return cached;
  }

  if (googleGeocodingKey()) {
    try {
      const g = await geocodeGoogle(trimmed);
      // H-V4-11: Return immediately on Google ZERO_RESULTS (`g !== null`) instead of
      // falling through to Nominatim, and cache both positive and negative results.
      if (g !== null) {
        await setCachedGeocode(cacheKey, g);
        return g;
      }
    } catch {
      // fall through to Nominatim only when Google Geocoding fails
    }
  }

  const url = new URL("https://nominatim.openstreetmap.org/search");
  url.searchParams.set("q", trimmed);
  url.searchParams.set("format", "json");
  url.searchParams.set("limit", "8");

  const res = await fetch(url.toString(), {
    headers: {
      "User-Agent": nominatimUserAgent(),
      Accept: "application/json",
    },
    next: { revalidate: 0 },
    signal: AbortSignal.timeout(8_000),
  });

  if (!res.ok) {
    throw new Error(`Geocoder HTTP ${res.status}`);
  }

  const data = (await res.json()) as NominatimItem[];
  const hits = Array.isArray(data)
    ? data.map((item) => {
        const lat = roundCoord(Number(item.lat));
        const lng = roundCoord(Number(item.lon));
        return {
          lat,
          lng,
          label: item.display_name,
          placeKey: formatPlaceKey(lat, lng),
        };
      })
    : [];

  await setCachedGeocode(cacheKey, hits);
  return hits;
}
