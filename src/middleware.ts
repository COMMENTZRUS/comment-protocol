import { NextResponse, type NextRequest } from "next/server";

const MEMES_HOST = "memes.commentprotocol.com";

const COMMON_SECURITY_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
};

const BASE_CSP_DIRECTIVES = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' 'unsafe-eval' https://challenges.cloudflare.com https://auth.privy.io https://maps.googleapis.com https://js.stripe.com https://va.vercel-scripts.com https://vitals.vercel-insights.com",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "img-src 'self' data: blob: https:",
  "font-src 'self' data: https://fonts.gstatic.com",
  "connect-src 'self' https: wss:",
  "frame-src 'self' https://auth.privy.io https://verify.walletconnect.com https://verify.walletconnect.org https://challenges.cloudflare.com https://js.stripe.com https://hooks.stripe.com https://id.worldcoin.org https://www.youtube.com https://www.youtube-nocookie.com",
  "worker-src 'self' blob:",
  "child-src 'self' blob: https://auth.privy.io https://verify.walletconnect.com https://verify.walletconnect.org",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "upgrade-insecure-requests",
];

const EMBED_CSP = [...BASE_CSP_DIRECTIVES, "frame-ancestors https:"].join("; ");
const DEFAULT_CSP = [...BASE_CSP_DIRECTIVES, "frame-ancestors 'none'"].join("; ");

export function middleware(req: NextRequest) {
  const host = req.headers.get("host")?.toLowerCase() ?? "";
  const { pathname } = req.nextUrl;

  let res: NextResponse;
  if (host === MEMES_HOST && pathname === "/") {
    const url = req.nextUrl.clone();
    url.pathname = "/memes";
    res = NextResponse.rewrite(url);
  } else {
    res = NextResponse.next();
  }

  for (const [key, value] of Object.entries(COMMON_SECURITY_HEADERS)) {
    res.headers.set(key, value);
  }

  if (pathname.startsWith("/embed/")) {
    res.headers.delete("X-Frame-Options");
    res.headers.set("Content-Security-Policy", EMBED_CSP);
  } else {
    res.headers.set("X-Frame-Options", "DENY");
    res.headers.set("Content-Security-Policy", DEFAULT_CSP);
  }

  return res;
}

export const config = {
  matcher: ["/((?!_next|favicon.ico|robots.txt|sitemap.xml).*)"],
};
