/**
 * CDS Aladin HiPS2FITS all-sky JPEG cutout (ICRS J2000, decimal degrees).
 * Covers 100% of the northern & southern sky in full-color DSS2 optical imagery.
 */
export function buildAladinHipsUrl(
  raDeg: number,
  decDeg: number,
  opts?: { pixels?: number; sizeDeg?: number; survey?: "color" | "red" }
): string {
  const pixels = opts?.pixels ?? 500;
  const sizeDeg = opts?.sizeDeg ?? 0.5;
  const hips =
    opts?.survey === "red" ? "CDS/P/DSS2/red" : "CDS/P/DSS2/color";
  const q = new URLSearchParams({
    hips,
    width: String(pixels),
    height: String(pixels),
    fov: String(sizeDeg),
    projection: "TAN",
    coordsys: "icrs",
    ra: String(raDeg),
    dec: String(decDeg),
    format: "jpg",
  });
  return `https://alasky.cds.unistra.fr/hips-image-services/hips2fits?${q.toString()}`;
}

/** NASA SkyView JPEG URL for a DSS2 Red cutout (ICRS J2000, decimal degrees). */
export function buildSkyViewDssUrl(
  raDeg: number,
  decDeg: number,
  opts?: { pixels?: number; sizeDeg?: number }
): string {
  const pixels = opts?.pixels ?? 500;
  const sizeDeg = opts?.sizeDeg ?? 0.5;
  const pos = `${raDeg},${decDeg}`;
  const q = new URLSearchParams({
    Position: pos,
    coordinates: "J2000",
    Survey: "DSS2 Red",
    Pixels: String(pixels),
    Size: String(sizeDeg),
    Return: "JPEG",
    projection: "Tan",
    scaling: "Linear",
  });
  return `https://skyview.gsfc.nasa.gov/current/cgi/runquery.pl?${q.toString()}`;
}

/**
 * Same-origin proxy URL that fetches a full-color DSS2 cutout from CDS Aladin
 * HiPS2FITS (falling back to NASA SkyView DSS2 Red) and returns it with a clean
 * `image/jpeg` Content-Type.
 */
export function buildSkyViewProxyUrl(
  raDeg: number,
  decDeg: number,
  opts?: { pixels?: number; sizeDeg?: number }
): string {
  const pixels = opts?.pixels ?? 500;
  const sizeDeg = opts?.sizeDeg ?? 0.5;
  const q = new URLSearchParams({
    ra: String(raDeg),
    dec: String(decDeg),
    pixels: String(pixels),
    size: String(sizeDeg),
  });
  return `/api/stars/cutout?${q.toString()}`;
}
