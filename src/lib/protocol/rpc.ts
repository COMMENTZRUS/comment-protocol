import { Connection, type Commitment, type ConnectionConfig } from "@solana/web3.js";
import { SOLANA_MAINNET_CHAIN_ID } from "@/lib/evm-chains";

export function defaultRpcUrl(): string {
  const configured = process.env.SOLANA_RPC_URL?.trim();
  if (configured) return configured;
  const chainRpc = process.env[`CHAIN_RPC_${SOLANA_MAINNET_CHAIN_ID}`]?.trim();
  if (chainRpc) return chainRpc;
  if (process.env.NODE_ENV === "production") {
    return "https://api.mainnet-beta.solana.com";
  }
  return "https://api.devnet.solana.com";
}

/**
 * Creates a Solana `Connection` with a bounded per-request `AbortSignal.timeout`
 * so hung RPC upstreams never stall Vercel lambdas indefinitely (H-V4-31).
 */
export function createSolanaConnection(
  commitment: Commitment = "confirmed",
  timeoutMs = 15_000,
  rpcUrl?: string,
): Connection {
  const endpoint = (rpcUrl?.trim() || defaultRpcUrl()).trim();
  const safeTimeoutMs =
    typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? Math.min(120_000, Math.max(500, Math.trunc(timeoutMs)))
      : 15_000;

  const timedFetch: typeof fetch = (input, init) => {
    const timeoutSignal = AbortSignal.timeout(safeTimeoutMs);
    let signal: AbortSignal = timeoutSignal;
    if (init?.signal) {
      signal =
        typeof AbortSignal.any === "function"
          ? AbortSignal.any([init.signal, timeoutSignal])
          : init.signal;
    }
    return globalThis.fetch(input, { ...init, signal });
  };

  const config: ConnectionConfig = {
    commitment,
    fetch: timedFetch,
  };
  return new Connection(endpoint, config);
}

/**
 * Strips pathname tokens (such as QuickNode/Alchemy path keys), query parameters
 * (such as Helius `?api-key=...`), hash fragments, and embedded basic-auth credentials
 * from an RPC URL, returning strictly the origin (`scheme://host[:port]`) (H-V4-05).
 */
export function redactRpcUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    if (parsed.origin && parsed.origin !== "null") {
      return parsed.origin;
    }
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return trimmed
      .replace(/((?:https?|wss?):\/\/)[^/@\s]+@/gi, "$1")
      .replace(/^((?:https?|wss?):\/\/[^/?#\s]+).*$/i, "$1")
      .replace(/[?#].*$/, "");
  }
}

function redactRpcMessageString(raw: string): string {
  return raw
    // Redact full http(s)/ws(s) URLs: strip userinfo, non-root path tokens, and query/hash
    .replace(
      /(https?|wss?):\/\/(?:[^/@\s"'<>]+@)?([^/?#\s"'<>]+)(\/[^?#\s"'<>]*)?([?#][^\s"'<>]*)?/gi,
      (_match, scheme: string, host: string, pathname?: string, queryOrHash?: string) => {
        const hasPathToken = Boolean(pathname && pathname !== "/");
        const cleanPath = hasPathToken ? "/[REDACTED]" : pathname === "/" ? "/" : "";
        const cleanQuery = queryOrHash ? "?[REDACTED]" : "";
        return `${scheme}://${host}${cleanPath}${cleanQuery}`;
      },
    )
    // Catch any standalone key/token query parameters outside full URLs
    .replace(/([?&](?:api[-_]?key|apikey|token|access_token|secret|key)=)[^&\s"'<>]+/gi, "$1[REDACTED]")
    // Catch embedded Bearer tokens if an upstream echoes auth headers
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[REDACTED]");
}

/**
 * Redacts embedded RPC URLs (`http://`, `https://`, `ws://`, `wss://`), path tokens,
 * query strings, credentials, and nested `err.cause` chains from error messages (H-V4-05).
 */
export function redactRpcError(err: unknown): string {
  const parts: string[] = [];
  const seen = new Set<unknown>();
  let current: unknown = err;

  for (let depth = 0; depth < 4 && current !== undefined && current !== null; depth += 1) {
    if (seen.has(current)) break;
    seen.add(current);

    const raw = current instanceof Error ? current.message : String(current);
    const sanitized = redactRpcMessageString(raw).trim();
    if (sanitized && !parts.some((existing) => existing.includes(sanitized))) {
      parts.push(sanitized);
    }

    if (current instanceof Error && "cause" in current && current.cause !== undefined) {
      current = current.cause;
    } else {
      break;
    }
  }

  if (parts.length === 0) return "RPC error";
  if (parts.length === 1) return parts[0];
  return `${parts[0]} (cause: ${parts.slice(1).join(" -> ")})`;
}
