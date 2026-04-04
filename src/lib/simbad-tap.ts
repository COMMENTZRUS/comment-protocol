export type SimbadStarRow = {
  simbadOid: string;
  mainId: string;
  raDeg: number;
  decDeg: number;
  otype: string;
};

const TAP_SYNC =
  "https://simbad.cds.unistra.fr/simbad/sim-tap/sync";

function tapUserAgent(): string {
  return (
    process.env.SIMBAD_USER_AGENT?.trim() ||
    "CommentProtocol/1.0 (educational; https://github.com/)"
  );
}

function sanitizeSearchToken(raw: string): string {
  const t = raw.trim().slice(0, 120);
  if (t.length === 0) return "";
  return t.replace(/'/g, "''").replace(/%/g, "").replace(/_/g, "");
}

function parseTapJson(text: string): SimbadStarRow[] {
  const j = JSON.parse(text) as {
    metadata?: { name: string }[];
    data?: unknown[][];
  };
  const meta = j.metadata;
  const rows = j.data;
  if (!meta?.length || !Array.isArray(rows)) return [];

  const idx = (name: string) => meta.findIndex((m) => m.name === name);
  const iOid = idx("oid");
  const iMain = idx("main_id");
  const iRa = idx("ra");
  const iDec = idx("dec");
  const iOtype = idx("otype");
  if (iOid < 0 || iMain < 0 || iRa < 0 || iDec < 0) return [];

  const out: SimbadStarRow[] = [];
  for (const row of rows) {
    if (!Array.isArray(row)) continue;
    const oid = row[iOid];
    const mainId = row[iMain];
    const ra = row[iRa];
    const dec = row[iDec];
    const otype = iOtype >= 0 ? row[iOtype] : "";
    if (typeof oid !== "number" && typeof oid !== "string") continue;
    if (typeof mainId !== "string") continue;
    if (typeof ra !== "number" || typeof dec !== "number") continue;
    if (!Number.isFinite(ra) || !Number.isFinite(dec)) continue;
    out.push({
      simbadOid: String(oid),
      mainId,
      raDeg: ra,
      decDeg: dec,
      otype: typeof otype === "string" ? otype : "",
    });
  }
  return out;
}

async function runTapQuery(query: string): Promise<SimbadStarRow[]> {
  const url = new URL(TAP_SYNC);
  url.searchParams.set("REQUEST", "doQuery");
  url.searchParams.set("LANG", "ADQL");
  url.searchParams.set("FORMAT", "json");
  url.searchParams.set("QUERY", query);

  const res = await fetch(url.toString(), {
    headers: { "User-Agent": tapUserAgent(), Accept: "application/json" },
    next: { revalidate: 0 },
  });
  if (!res.ok) {
    throw new Error(`SIMBAD TAP HTTP ${res.status}`);
  }
  const text = await res.text();
  return parseTapJson(text);
}

/** Resolve a single object by SIMBAD internal oid. */
export async function simbadFetchByOid(
  oid: string
): Promise<SimbadStarRow | null> {
  if (!/^\d+$/.test(oid)) return null;
  const rows = await runTapQuery(
    `SELECT TOP 1 oid, main_id, ra, dec, otype FROM basic WHERE oid = ${oid} AND ra IS NOT NULL AND dec IS NOT NULL`
  );
  return rows[0] ?? null;
}

/** Search by main identifier substring (case-insensitive). */
export async function simbadSearchMainId(
  q: string
): Promise<SimbadStarRow[]> {
  const token = sanitizeSearchToken(q);
  if (token.length < 1) return [];
  const rows = await runTapQuery(
    `SELECT TOP 25 oid, main_id, ra, dec, otype FROM basic ` +
      `WHERE UPPER(main_id) LIKE UPPER('%${token}%') AND ra IS NOT NULL AND dec IS NOT NULL ` +
      `ORDER BY main_id`
  );
  return rows;
}
