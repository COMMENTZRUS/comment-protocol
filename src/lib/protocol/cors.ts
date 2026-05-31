const DEFAULT_ORIGINS = [
  "http://localhost:5173",
  "http://127.0.0.1:5173",
  "https://topnews.network",
  "https://www.topnews.network",
];

export function v1CorsHeaders(requestOrigin: string | null): HeadersInit {
  const allowed = (process.env.CORS_ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const origins = allowed.length > 0 ? allowed : DEFAULT_ORIGINS;
  const origin =
    requestOrigin && origins.includes(requestOrigin) ? requestOrigin : origins[0];
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, PUT, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    Vary: "Origin",
  };
}

export function withV1Cors<T extends Response>(res: T, requestOrigin: string | null): T {
  const headers = v1CorsHeaders(requestOrigin);
  for (const [key, value] of Object.entries(headers)) {
    res.headers.set(key, value);
  }
  return res;
}
