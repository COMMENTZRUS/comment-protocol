/** NASA SkyView JPEG URL for a small DSS2 cutout (ICRS J2000, decimal degrees). */
export function buildSkyViewDssUrl(
  raDeg: number,
  decDeg: number,
  opts?: { pixels?: number; sizeDeg?: number }
): string {
  const pixels = opts?.pixels ?? 500;
  const sizeDeg = opts?.sizeDeg ?? 0.35;
  const pos = `${raDeg},${decDeg}`;
  const q = new URLSearchParams({
    Position: pos,
    coordinates: "J2000",
    Survey: "DSS2",
    Pixels: String(pixels),
    Size: String(sizeDeg),
    Return: "JPEG",
    projection: "Tan",
    scaling: "Linear",
  });
  return `https://skyview.gsfc.nasa.gov/current/cgi/runquery.pl?${q.toString()}`;
}

/**
 * Same-origin proxy URL that fetches the NASA SkyView DSS2 cutout and returns it
 * with a proper `image/jpeg` Content-Type (avoiding browser ORB/CORB blocks when
 * NASA SkyView labels JPEGs as `text/html`).
 */
export function buildSkyViewProxyUrl(
  raDeg: number,
  decDeg: number,
  opts?: { pixels?: number; sizeDeg?: number }
): string {
  const pixels = opts?.pixels ?? 500;
  const sizeDeg = opts?.sizeDeg ?? 0.35;
  const q = new URLSearchParams({
    ra: String(raDeg),
    dec: String(decDeg),
    pixels: String(pixels),
    size: String(sizeDeg),
  });
  return `/api/stars/cutout?${q.toString()}`;
}
