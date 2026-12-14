export type SimbadStarRow = {
  simbadOid: string;
  mainId: string;
  raDeg: number;
  decDeg: number;
  otype: string;
  /** Friendly common name when matched via SIMBAD `NAME ...` identifier. */
  commonName?: string;
};

/**
 * SIMBAD TAP sync mirrors.
 * Harvard CfA mirror is the primary default because Strasbourg CDS hosts
 * (`simbad.cds.unistra.fr` / `simbad.unistra.fr`) have experienced 404 outages.
 * Override primary mirror via SIMBAD_TAP_SYNC_URL.
 */
const DEFAULT_TAP_MIRRORS = [
  "https://simbad.cfa.harvard.edu/simbad/sim-tap/sync",
  "https://simbad.cds.unistra.fr/simbad/sim-tap/sync",
  "https://simbad.unistra.fr/simbad/sim-tap/sync",
];

const parsedTapTimeout = Number(process.env.SIMBAD_TAP_TIMEOUT_MS ?? "9000");
const TAP_TIMEOUT_MS =
  Number.isFinite(parsedTapTimeout) && parsedTapTimeout > 0
    ? parsedTapTimeout
    : 9000;
const HEALTHY_MIRROR_TTL_MS = 5 * 60 * 1000;

let preferredMirror: { url: string; expiresAt: number } | null = null;

function tapMirrorOrder(): string[] {
  const ordered: string[] = [];
  const envUrl = process.env.SIMBAD_TAP_SYNC_URL?.trim();
  if (envUrl) ordered.push(envUrl);
  if (preferredMirror && preferredMirror.expiresAt > Date.now()) {
    ordered.push(preferredMirror.url);
  }
  for (const m of DEFAULT_TAP_MIRRORS) {
    ordered.push(m);
  }
  return [...new Set(ordered)];
}

function tapUserAgent(): string {
  return (
    process.env.SIMBAD_USER_AGENT?.trim() ||
    "CommentProtocol/1.0 (SIMBAD TAP; https://github.com/COMMENTZRUS/comment-protocol)"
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

function toTitleCase(input: string): string {
  return input
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
    .join(" ");
}

const BAYER_GREEK: Record<string, string> = {
  alpha: "alf",
  beta: "bet",
  gamma: "gam",
  delta: "del",
  epsilon: "eps",
  zeta: "zet",
  eta: "eta",
  theta: "tet",
  iota: "iot",
  kappa: "kap",
  lambda: "lam",
  mu: "mu.",
  nu: "nu.",
  xi: "ksi",
  omicron: "omi",
  pi: "pi.",
  rho: "rho",
  sigma: "sig",
  tau: "tau",
  upsilon: "ups",
  phi: "phi",
  chi: "chi",
  psi: "psi",
  omega: "ome",
};

const CONSTELLATION_ABBR: Record<string, string> = {
  andromedae: "And",
  andromeda: "And",
  aquarii: "Aqr",
  aquilae: "Aql",
  arietis: "Ari",
  aurigae: "Aur",
  bootis: "Boo",
  cancri: "Cnc",
  "canis majoris": "CMa",
  "canis minoris": "CMi",
  capricorni: "Cap",
  cassiopeiae: "Cas",
  centauri: "Cen",
  cygni: "Cyg",
  draconis: "Dra",
  eridani: "Eri",
  geminorum: "Gem",
  herculis: "Her",
  leonis: "Leo",
  librae: "Lib",
  lyrae: "Lyr",
  orionis: "Ori",
  pegasi: "Peg",
  persei: "Per",
  piscium: "Psc",
  sagittarii: "Sgr",
  scorpii: "Sco",
  tauri: "Tau",
  "ursae majoris": "UMa",
  "ursae minoris": "UMi",
  virginis: "Vir",
};

function bayerCandidate(token: string): string | null {
  const parts = token.trim().split(/\s+/);
  if (parts.length < 2) return null;
  const greek = BAYER_GREEK[parts[0].toLowerCase()];
  if (!greek) return null;
  const restLower = parts.slice(1).join(" ").toLowerCase();
  const abbr = CONSTELLATION_ABBR[restLower];
  if (abbr) return `* ${greek} ${abbr}`;
  if (parts[1].length >= 3) {
    const short =
      parts[1].charAt(0).toUpperCase() + parts[1].slice(1, 3).toLowerCase();
    return `* ${greek} ${short}`;
  }
  return null;
}

function extractCommonName(matchedId: unknown): string | undefined {
  if (typeof matchedId !== "string") return undefined;
  const trimmed = matchedId.trim();
  if (/^NAME\s+/i.test(trimmed)) {
    return trimmed.replace(/^NAME\s+/i, "").trim();
  }
  return undefined;
}

function dedupeRows(rows: SimbadStarRow[], max: number): SimbadStarRow[] {
  const out: SimbadStarRow[] = [];
  const byOid = new Map<string, SimbadStarRow>();
  for (const row of rows) {
    const existing = byOid.get(row.simbadOid);
    if (existing) {
      if (!existing.commonName && row.commonName) {
        existing.commonName = row.commonName;
      }
      continue;
    }
    byOid.set(row.simbadOid, row);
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

  const idx = (name: string) =>
    meta.findIndex((m) => m.name.toLowerCase() === name.toLowerCase());
  const iOid = idx("oid");
  const iMain = idx("main_id");
  const iRa = idx("ra");
  const iDec = idx("dec");
  const iOtype = idx("otype");
  const iMatched = idx("matched_id");
  if (iOid < 0 || iMain < 0 || iRa < 0 || iDec < 0) return [];

  const out: SimbadStarRow[] = [];
  for (const row of rows) {
    if (!Array.isArray(row)) continue;
    const oid = row[iOid];
    const mainId = row[iMain];
    const ra = row[iRa];
    const dec = row[iDec];
    const otype = iOtype >= 0 ? row[iOtype] : "";
    const matchedId = iMatched >= 0 ? row[iMatched] : undefined;
    if (typeof oid !== "number" && typeof oid !== "string") continue;
    if (typeof mainId !== "string") continue;
    if (typeof ra !== "number" || typeof dec !== "number") continue;
    if (!Number.isFinite(ra) || !Number.isFinite(dec)) continue;
    const commonName =
      extractCommonName(matchedId) ?? extractCommonName(mainId);
    out.push({
      simbadOid: String(oid),
      mainId,
      raDeg: ra,
      decDeg: dec,
      otype: typeof otype === "string" ? otype : "",
      ...(commonName ? { commonName } : {}),
    });
  }
  return out;
}

async function runTapQuery(query: string): Promise<SimbadStarRow[]> {
  const mirrors = tapMirrorOrder();
  let lastError: unknown;
  for (const url of mirrors) {
    try {
      const rows = await runTapQueryAgainst(url, query);
      preferredMirror = { url, expiresAt: Date.now() + HEALTHY_MIRROR_TTL_MS };
      return rows;
    } catch (e) {
      lastError = e;
      if (preferredMirror?.url === url) {
        preferredMirror = null;
      }
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error("All SIMBAD TAP mirrors failed");
}

async function runTapQueryAgainst(
  url: string,
  query: string
): Promise<SimbadStarRow[]> {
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
    const snippet = text.replace(/\s+/g, " ").trim().slice(0, 200);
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

async function fetchCommonNameForOid(oid: string): Promise<string | undefined> {
  if (!/^\d{1,18}$/.test(oid)) return undefined;
  const mirrors = tapMirrorOrder();
  const query = `SELECT TOP 1 id FROM ident WHERE oidref = ${oid} AND id LIKE 'NAME %'`;
  for (const url of mirrors) {
    try {
      const body = new URLSearchParams({
        REQUEST: "doQuery",
        LANG: "ADQL",
        FORMAT: "json",
        QUERY: query,
      });
      const res = await fetch(url, {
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
      if (!res.ok) continue;
      const text = (await res.text()).trim();
      if (!text.startsWith("{")) continue;
      const j = JSON.parse(text) as { data?: unknown[][] };
      const rawId = j.data?.[0]?.[0];
      return extractCommonName(rawId);
    } catch {
      continue;
    }
  }
  return undefined;
}

/** Resolve a single object by SIMBAD internal oid. */
export async function simbadFetchByOid(
  oid: string
): Promise<SimbadStarRow | null> {
  if (!/^\d{1,18}$/.test(oid)) return null;
  const rows = await runTapQuery(
    `SELECT TOP 1 oid, main_id, ra, dec, otype FROM basic WHERE oid = ${oid} AND ra IS NOT NULL AND dec IS NOT NULL`
  );
  const row = rows[0];
  if (!row) return null;
  if (!row.commonName) {
    const commonName = await fetchCommonNameForOid(oid).catch(() => undefined);
    if (commonName) row.commonName = commonName;
  }
  return row;
}

/**
 * Search SIMBAD by common name (`ident.id` with `NAME ...`), Bayer designation,
 * or catalog identifier (`HD ...`, `HIP ...`, `* ...`).
 */
export async function simbadSearchMainId(
  q: string
): Promise<SimbadStarRow[]> {
  const token = sanitizeSearchToken(q);
  if (token.length < 1) return [];

  const title = toTitleCase(token);
  const upper = token.toUpperCase();
  const bayer = bayerCandidate(token);

  const exactCandidates = [
    ...new Set(
      [
        `NAME ${title}`,
        `NAME ${token}`,
        token,
        title,
        upper,
        `* ${token}`,
        bayer,
      ].filter((v): v is string => Boolean(v && v.length > 0))
    ),
  ];

  const exactInList = exactCandidates.map((c) => `'${c}'`).join(", ");

  // Stage 1: Indexed exact match on `ident.id` (~200ms on CfA mirror).
  let exactRows: SimbadStarRow[] = [];
  let stage1Error: unknown = null;
  try {
    exactRows = await runTapQuery(
      `SELECT TOP 20 b.oid, b.main_id, b.ra, b.dec, b.otype, i.id AS matched_id ` +
        `FROM ident AS i JOIN basic AS b ON b.oid = i.oidref ` +
        `WHERE i.id IN (${exactInList}) AND b.ra IS NOT NULL AND b.dec IS NOT NULL`
    );
  } catch (e) {
    stage1Error = e;
  }

  const dedupedExact = dedupeRows(exactRows, 20);
  if (dedupedExact.length >= 6) {
    return dedupedExact;
  }

  // Stage 2: Indexed prefix match on `ident.id` for partial names & catalog IDs.
  const prefixClauses = [
    `i.id LIKE 'NAME ${title}%'`,
    ...(token !== title ? [`i.id LIKE 'NAME ${token}%'`] : []),
    `i.id LIKE '${token}%'`,
    ...(upper !== token ? [`i.id LIKE '${upper}%'`] : []),
    ...(bayer ? [`i.id LIKE '${bayer}%'`] : []),
  ];

  let prefixRows: SimbadStarRow[] = [];
  let stage2Error: unknown = null;
  try {
    prefixRows = await runTapQuery(
      `SELECT TOP 25 b.oid, b.main_id, b.ra, b.dec, b.otype, i.id AS matched_id ` +
        `FROM ident AS i JOIN basic AS b ON b.oid = i.oidref ` +
        `WHERE (${prefixClauses.join(" OR ")}) AND b.ra IS NOT NULL AND b.dec IS NOT NULL`
    );
  } catch (e) {
    stage2Error = e;
  }

  if (stage1Error && stage2Error) {
    throw stage1Error instanceof Error
      ? stage1Error
      : new Error("SIMBAD search failed");
  }

  return dedupeRows([...dedupedExact, ...prefixRows], 25);
}
