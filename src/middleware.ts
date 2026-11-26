import { NextResponse, type NextRequest } from "next/server";

const MEMES_HOST = "memes.commentprotocol.com";

const COMMON_SECURITY_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
};

const EMBED_CSP = "frame-ancestors https:; object-src 'none'; base-uri 'self'; form-action 'self'";
const DEFAULT_CSP = "frame-ancestors 'none'; object-src 'none'; base-uri 'self'; form-action 'self'";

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
