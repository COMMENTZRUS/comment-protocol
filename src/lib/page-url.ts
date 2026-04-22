const MAX_PAGE_URL = 2048;

/**
 * Normalizes a page URL used for per-page comment threads.
 * - only http(s)
 * - trims whitespace
 * - removes hash fragments
 */
export function normalizePageUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.length > MAX_PAGE_URL) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  parsed.hash = "";
  return parsed.toString();
}
