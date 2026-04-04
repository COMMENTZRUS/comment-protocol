export function roundCoord(n: number, decimals = 6): number {
  const f = 10 ** decimals;
  return Math.round(n * f) / f;
}

/** Canonical key for deduping map threads (6 dp ≈ 0.1 m). */
export function formatPlaceKey(lat: number, lng: number): string {
  return `${roundCoord(lat)},${roundCoord(lng)}`;
}

export function parseLatLngQuery(
  latStr: string | undefined,
  lngStr: string | undefined
): { lat: number; lng: number } | null {
  if (latStr === undefined || lngStr === undefined) return null;
  const lat = Number(latStr);
  const lng = Number(lngStr);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
  return { lat, lng };
}

/** Parse "lat, lng" or "lat,lng" pasted by users. */
export function tryParseCoordinatePair(q: string): { lat: number; lng: number } | null {
  const m = q.trim().match(
    /^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/
  );
  if (!m) return null;
  const lat = Number(m[1]);
  const lng = Number(m[2]);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
  return { lat, lng };
}
