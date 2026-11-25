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
