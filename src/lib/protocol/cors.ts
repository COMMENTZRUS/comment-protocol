import { NextResponse } from "next/server";

const FIRST_PARTY_PROD_ORIGINS = [
  "https://commentprotocol.com",
  "https://www.commentprotocol.com",
  "https://topnews.network",
  "https://www.topnews.network",
];

const PROD_ORIGINS = [
  ...FIRST_PARTY_PROD_ORIGINS,
  "https://streamytv.xyz",
  "https://www.streamytv.xyz",
  "https://streamy.rocks",
  "https://www.streamy.rocks",
  "https://streamy-rocks-react.vercel.app",
  "https://ratemy.video",
  "https://www.ratemy.video",
  "https://ratemyvideo.xyz",
  "https://www.ratemyvideo.xyz",
];

const DEV_ORIGINS = [
  "http://localhost:5173",
  "http://127.0.0.1:5173",
  "http://localhost:3000",
];

const CHROME_EXTENSION_ORIGIN_RE = /^chrome-extension:\/\/[a-p]{32}$/i;
const MOZ_EXTENSION_ORIGIN_RE =
  /^moz-extension:\/\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

let warnedUnpinnedChromeExtensions = false;

function getDefaultOrigins(): string[] {
  return process.env.NODE_ENV !== "production"
    ? [...DEV_ORIGINS, ...PROD_ORIGINS]
    : PROD_ORIGINS;
}

function getFirstPartyOrigins(): string[] {
  return process.env.NODE_ENV !== "production"
    ? [...DEV_ORIGINS, ...FIRST_PARTY_PROD_ORIGINS]
    : FIRST_PARTY_PROD_ORIGINS;
}

function allowedOrigins(): string[] {
  const fromEnv = (process.env.CORS_ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return fromEnv.length > 0 ? fromEnv : getDefaultOrigins();
}

function isAllowedExtensionOrigin(origin: string): boolean {
  const isChromeExt = CHROME_EXTENSION_ORIGIN_RE.test(origin);
  const isMozExt = MOZ_EXTENSION_ORIGIN_RE.test(origin);
  if (!isChromeExt && !isMozExt) {
    return false;
  }

  const rawPinned = (process.env.EXTENSION_ALLOWED_ORIGINS ?? "").trim();
  if (rawPinned) {
    if (rawPinned.toLowerCase() === "none" || rawPinned.toLowerCase() === "deny") {
      return false;
    }
    const pinned = rawPinned
      .split(",")
      .map((s) => s.trim())
      .filter((s) => CHROME_EXTENSION_ORIGIN_RE.test(s) || MOZ_EXTENSION_ORIGIN_RE.test(s));
    return pinned.includes(origin);
  }

  // H-21: Fail closed in production when EXTENSION_ALLOWED_ORIGINS is unset — never allow
  // unpinned chrome-extension:// or moz-extension:// origins in Access-Control-Allow-Origin.
  if (process.env.NODE_ENV === "production") {
    if (!warnedUnpinnedChromeExtensions) {
      warnedUnpinnedChromeExtensions = true;
      console.warn(
        "[cors] EXTENSION_ALLOWED_ORIGINS is not configured in production; rejecting unpinned browser extension CORS origins."
      );
    }
    return false;
  }
  return true;
}

export function isFirstPartyOrigin(requestOrigin: string | null): boolean {
  if (!requestOrigin) return false;
  return getFirstPartyOrigins().includes(requestOrigin);
}

/**
 * Strict first-party CORS headers for financial, account, PoH, sponsor, and admin routes (M-V4-18).
 * Allows strictly `commentprotocol.com`, `www.commentprotocol.com`, `topnews.network`, and
 * `www.topnews.network` (plus localhost in non-production) — NO extensions or third-party partners.
 */
export function firstPartyCorsHeaders(requestOrigin: string | null): HeadersInit {
  const origins = getFirstPartyOrigins();
  const headers: Record<string, string> = {
    "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, x-ftdp-consent-flags",
    Vary: "Origin",
  };
  if (requestOrigin && origins.includes(requestOrigin)) {
    headers["Access-Control-Allow-Origin"] = requestOrigin;
  }
  return headers;
}

/**
 * Cache-friendly CORS headers for unauthenticated public CDN GET responses (H-13).
 * Uses `Access-Control-Allow-Origin: *` and deliberately omits `Vary: Origin` so
 * Firefox `moz-extension://<random-uuid>` and multi-origin callers share a single
 * edge cache entry without Origin cache-busting amplification.
 */
export function publicCachedCorsHeaders(): HeadersInit {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers":
      "Content-Type, Authorization, x-ftdp-consent-flags, x-topnews-headline-attestation",
  };
}

export function withPublicCachedCors<T extends Response>(res: T): T {
  const headers = publicCachedCorsHeaders();
  for (const [key, value] of Object.entries(headers)) {
    res.headers.set(key, value);
  }
  const existingVary = res.headers.get("vary");
  if (existingVary) {
    const remaining = existingVary
      .split(",")
      .map((v) => v.trim())
      .filter((v) => v.length > 0 && v.toLowerCase() !== "origin");
    if (remaining.length > 0) {
      res.headers.set("Vary", remaining.join(", "));
    } else {
      res.headers.delete("Vary");
    }
  }
  return res;
}

export function withFirstPartyCors<T extends Response>(
  res: T,
  requestOrigin: string | null
): T {
  const headers = firstPartyCorsHeaders(requestOrigin);
  for (const [key, value] of Object.entries(headers)) {
    res.headers.set(key, value);
  }
  return res;
}

export function firstPartyCorsPreflight(req: Request): NextResponse {
  return new NextResponse(null, {
    status: 204,
    headers: firstPartyCorsHeaders(req.headers.get("origin")),
  });
}

/** CORS headers for v1 API. Only reflects Origin when it is on the allowlist or a valid browser extension origin. */
export function v1CorsHeaders(requestOrigin: string | null): HeadersInit {
  const origins = allowedOrigins();
  const headers: Record<string, string> = {
    "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers":
      "Content-Type, Authorization, x-ftdp-consent-flags, x-topnews-headline-attestation",
    Vary: "Origin",
  };
  if (
    requestOrigin &&
    (origins.includes(requestOrigin) || isAllowedExtensionOrigin(requestOrigin))
  ) {
    headers["Access-Control-Allow-Origin"] = requestOrigin;
  }
  return headers;
}

export function withV1Cors<T extends Response>(res: T, requestOrigin: string | null): T {
  const headers = v1CorsHeaders(requestOrigin);
  for (const [key, value] of Object.entries(headers)) {
    res.headers.set(key, value);
  }
  return res;
}

export function v1CorsPreflight(req: Request): NextResponse {
  return new NextResponse(null, {
    status: 204,
    headers: v1CorsHeaders(req.headers.get("origin")),
  });
}
