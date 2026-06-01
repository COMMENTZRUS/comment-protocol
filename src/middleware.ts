import { NextResponse, type NextRequest } from "next/server";

const MEMES_HOST = "memes.commentprotocol.com";

const SECURITY_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
};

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

  for (const [key, value] of Object.entries(SECURITY_HEADERS)) {
    res.headers.set(key, value);
  }

  return res;
}

export const config = {
  matcher: ["/((?!_next|favicon.ico|robots.txt|sitemap.xml).*)"],
};
