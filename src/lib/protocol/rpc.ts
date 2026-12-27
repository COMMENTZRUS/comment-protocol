export function defaultRpcUrl(): string {
  const configured = process.env.SOLANA_RPC_URL?.trim();
  if (configured) return configured;
  if (process.env.NODE_ENV === "production") {
    return "https://api.mainnet-beta.solana.com";
  }
  return "https://api.devnet.solana.com";
}

/**
 * Strips query parameters (such as Helius `?api-key=...`), hash fragments, and
 * embedded basic-auth credentials from a Solana RPC URL before logging or returning
 * it in status/health endpoints.
 */
export function redactRpcUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    const pathname = parsed.pathname === "/" ? "" : parsed.pathname;
    return `${parsed.origin}${pathname}`;
  } catch {
    return trimmed
      .replace(/\/\/[^/@\s]+@/g, "//")
      .replace(/[?#].*$/, "");
  }
}

/** Redacts embedded RPC query strings, credentials, and `api-key` params from error messages. */
export function redactRpcError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw
    .replace(/(https?:\/\/)[^/@\s]+@/gi, "$1")
    .replace(/(https?:\/\/[^\s?#"'<>]+)[?#][^\s"'<>]*/gi, "$1?[REDACTED]")
    .replace(/([?&]api[-_]?key=)[^&\s"'<>]+/gi, "$1[REDACTED]");
}
