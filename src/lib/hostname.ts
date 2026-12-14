/**
 * Simple registrable-hostname check (ASCII labels); punycode not expanded.
 */
const HOST_RE =
  /^(?!-)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;

export function normalizeHostnameInput(raw: string): string | null {
  let s = raw.trim().toLowerCase();
  s = s.replace(/^https?:\/\//, "");
  s = s.split("/")[0] ?? "";
  s = s.split(":")[0] ?? "";
  if (s.length === 0 || s.length > 253 || !HOST_RE.test(s)) return null;
  return s;
}

/**
 * Safely URL-decodes and lowercases a route `[hostname]` param without throwing
 * `URIError` on malformed percent-encoding.
 */
export function decodeHostnameParam(raw: string): string | null {
  try {
    const decoded = decodeURIComponent(raw).trim().toLowerCase();
    return decoded.length > 0 ? decoded : null;
  } catch {
    return null;
  }
}

export function stripWww(host: string): string {
  return host.trim().toLowerCase().replace(/^www\./, "");
}

/**
 * Returns deduplicated hostname lookup candidates `[apex, "www." + apex]`
 * plus the lowercased original when distinct.
 */
export function apexHostCandidates(host: string): string[] {
  const norm = host.trim().toLowerCase();
  if (!norm) return [];
  const apex = stripWww(norm);
  const candidates = new Set<string>([apex, `www.${apex}`]);
  if (norm !== apex && norm !== `www.${apex}`) {
    candidates.add(norm);
  }
  return Array.from(candidates);
}

/**
 * Best-effort UI input cleaner that strips protocol, path/query/hash, port,
 * and leading `www.` without rejecting partial inputs while typing.
 */
export function cleanDomainInput(raw: string): string {
  const stripped =
    raw
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//, "")
      .split(/[/?#]/)[0] ?? "";
  return stripWww(stripped.split(":")[0] ?? "");
}

/**
 * Safely URL-decodes a route/query host param, strips protocol/path/port/www,
 * and validates it as a registrable ASCII hostname.
 */
export function cleanHostParam(raw: string): string | null {
  const decoded = decodeHostnameParam(raw);
  if (!decoded) return null;
  const normalized = normalizeHostnameInput(decoded);
  if (!normalized) return null;
  const apex = stripWww(normalized);
  return normalizeHostnameInput(apex);
}

export function hostMatchesDomain(
  candidateHost: string,
  domainHost: string
): boolean {
  const normCandidate = stripWww(candidateHost);
  const normDomain = stripWww(domainHost);
  if (!normCandidate || !normDomain) return false;
  return (
    normCandidate === normDomain || normCandidate.endsWith(`.${normDomain}`)
  );
}

export function targetUrlMatchesHost(targetId: string, apex: string): boolean {
  try {
    const u = new URL(targetId);
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    return hostMatchesDomain(u.hostname, apex);
  } catch {
    return false;
  }
}

export function extractApexHostFromTarget(
  targetType: string,
  targetId: string
): string | null {
  if (targetType === "domain") {
    const norm = normalizeHostnameInput(targetId);
    return norm ? normalizeHostnameInput(stripWww(norm)) : null;
  }
  if (targetType === "url") {
    try {
      const u = new URL(targetId);
      if (u.protocol !== "http:" && u.protocol !== "https:") return null;
      return normalizeHostnameInput(stripWww(u.hostname));
    } catch {
      return null;
    }
  }
  return null;
}
