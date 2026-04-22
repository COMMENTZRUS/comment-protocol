import { NextResponse, type NextRequest } from "next/server";

const MEMES_HOST = "memes.commentprotocol.com";

export function middleware(req: NextRequest) {
  const host = req.headers.get("host")?.toLowerCase() ?? "";
  const { pathname } = req.nextUrl;

  if (host === MEMES_HOST && pathname === "/") {
    const url = req.nextUrl.clone();
    url.pathname = "/memes";
    return NextResponse.rewrite(url);
  }

  return NextResponse.next();
}

export const config = {
  matcher: ["/((?!_next|favicon.ico|robots.txt|sitemap.xml).*)"],
};

