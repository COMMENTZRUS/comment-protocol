import { NextResponse } from "next/server";

const PROD_ORIGINS = [
  "https://topnews.network",
  "https://www.topnews.network",
  "https://commentprotocol.com",
  "https://www.commentprotocol.com",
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

const BROWSER_EXTENSION_ORIGIN_RE =
  /^(?:chrome-extension:\/\/[a-p]{32}|moz-extension:\/\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

function getDefaultOrigins(): string[] {
  return process.env.NODE_ENV !== "production"
    ? [...DEV_ORIGINS, ...PROD_ORIGINS]
    : PROD_ORIGINS;
}

function allowedOrigins(): string[] {
  const fromEnv = (process.env.CORS_ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return fromEnv.length > 0 ? fromEnv : getDefaultOrigins();
}

const MOZ_EXTENSION_ORIGIN_RE =
  /^moz-extension:\/\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isAllowedExtensionOrigin(origin: string): boolean {
  // Firefox assigns a unique random UUID per user install, so never block valid moz-extension:// UUIDs
  if (MOZ_EXTENSION_ORIGIN_RE.test(origin)) {
    return true;
  }
  const pinned = (process.env.EXTENSION_ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (pinned.length > 0) {
    return pinned.includes(origin);
  }
  return BROWSER_EXTENSION_ORIGIN_RE.test(origin);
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
