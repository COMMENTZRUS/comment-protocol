export type SimbadStarRow = {
  simbadOid: string;
  mainId: string;
  raDeg: number;
  decDeg: number;
  otype: string;
};

/**
 * SIMBAD TAP sync (CDS). Legacy host `simbad.cds.unistra.fr` can fail from some
 * networks; default is the current SIMBAD site. Override with SIMBAD_TAP_SYNC_URL.
 */
const DEFAULT_TAP_SYNC = "https://simbad.unistra.fr/simbad/sim-tap/sync";
const FALLBACK_TAP_SYNC = "https://simbad.cds.unistra.fr/simbad/sim-tap/sync";
const TAP_TIMEOUT_MS = Number(process.env.SIMBAD_TAP_TIMEOUT_MS ?? "4500");

function tapSyncUrl(): string {
  return process.env.SIMBAD_TAP_SYNC_URL?.trim() || DEFAULT_TAP_SYNC;
}

function tapUserAgent(): string {
  return (
    process.env.SIMBAD_USER_AGENT?.trim() ||
    "CommentProtocol/1.0 (SIMBAD TAP; https://github.com/commentz112/comment-protocol)"
  );
}

function sanitizeSearchToken(raw: string): string {
  const cleaned = raw
    .replace(/[\x00-\x1F\x7F\\]+/g, " ")
    .replace(/[^A-Za-z0-9 .+\-*[\]()]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 64)
    .trim();
  return cleaned;
}

function wildcardToken(token: string): string {
  return token.split(/\s+/).filter(Boolean).slice(0, 3).join("%");
}

function dedupeRows(rows: SimbadStarRow[], max: number): SimbadStarRow[] {
  const out: SimbadStarRow[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (seen.has(row.simbadOid)) continue;
    seen.add(row.simbadOid);
    out.push(row);
    if (out.length >= max) break;
  }
  return out;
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
  const primaryUrl = tapSyncUrl();
  const fallbackUrl = primaryUrl === FALLBACK_TAP_SYNC ? DEFAULT_TAP_SYNC : FALLBACK_TAP_SYNC;
  try {
    return await runTapQueryAgainst(primaryUrl, query);
  } catch {
    return runTapQueryAgainst(fallbackUrl, query);
  }
}

async function runTapQueryAgainst(url: string, query: string): Promise<SimbadStarRow[]> {
  const body = new URLSearchParams();
  body.set("REQUEST", "doQuery");
  body.set("LANG", "ADQL");
  body.set("FORMAT", "json");
  body.set("QUERY", query);

  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: {
        "User-Agent": tapUserAgent(),
        Accept: "application/json, text/plain;q=0.9,*/*;q=0.8",
        "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
      },
      body: body.toString(),
      cache: "no-store",
      signal: AbortSignal.timeout(TAP_TIMEOUT_MS),
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : "request failed";
    throw new Error(`SIMBAD TAP request failed (${msg})`);
  }

  const text = await res.text();
  if (!res.ok) {
    const snippet = text.replace(/\s+/g, " ").trim().slice(0, 280);
    throw new Error(
      snippet
        ? `SIMBAD TAP HTTP ${res.status}: ${snippet}`
        : `SIMBAD TAP HTTP ${res.status}`
    );
  }

  const trimmed = text.trim();
  if (!trimmed.startsWith("{")) {
    const snippet = trimmed.slice(0, 200).replace(/\s+/g, " ");
    throw new Error(
      snippet
        ? `SIMBAD returned non-JSON: ${snippet}`
        : "SIMBAD returned an empty or non-JSON response"
    );
  }

  try {
    return parseTapJson(trimmed);
  } catch (e) {
    const msg = e instanceof Error ? e.message : "parse error";
    throw new Error(`SIMBAD JSON parse failed (${msg})`);
  }
}

/** Resolve a single object by SIMBAD internal oid. */
export async function simbadFetchByOid(
  oid: string
): Promise<SimbadStarRow | null> {
  if (!/^\d{1,18}$/.test(oid)) return null;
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
  const wild = wildcardToken(token);

  // Fast path: exact/prefix matches are usually the best user intent.
  const priorityRows = await runTapQuery(
    `SELECT TOP 15 oid, main_id, ra, dec, otype FROM basic ` +
      `WHERE (main_id = '${token}' OR main_id LIKE '${token}%' OR main_id LIKE '${wild}%') ` +
      `AND ra IS NOT NULL AND dec IS NOT NULL ORDER BY main_id`
  ).catch(() => []);

  // Fallback broad search for partial middle matches.
  const broadRows =
    priorityRows.length >= 10
      ? []
      : await runTapQuery(
          `SELECT TOP 25 oid, main_id, ra, dec, otype FROM basic ` +
            `WHERE (main_id LIKE '%${token}%' OR main_id LIKE '%${wild}%') ` +
            `AND ra IS NOT NULL AND dec IS NOT NULL ORDER BY main_id`
        ).catch(() => []);

  return dedupeRows([...priorityRows, ...broadRows], 25);
}
