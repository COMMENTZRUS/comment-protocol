import { NextResponse, type NextRequest } from "next/server";

const MEMES_HOST = "memes.commentprotocol.com";

const BASE_SECURITY_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
};

const FRAME_SOURCES =
  "'self' https://auth.privy.io https://*.privy.io https://verify.walletconnect.com https://verify.walletconnect.org https://secure.walletconnect.com https://secure.walletconnect.org https://secure-mobile.walletconnect.com https://secure-mobile.walletconnect.org https://keys.coinbase.com https://challenges.cloudflare.com https://hcaptcha.com https://*.hcaptcha.com https://js.stripe.com https://hooks.stripe.com https://checkout.stripe.com https://m.stripe.network https://id.worldcoin.org https://www.youtube.com https://www.youtube-nocookie.com https://player.vimeo.com https://open.spotify.com https://w.soundcloud.com";

export function buildContentSecurityPolicy(
  pathname: string,
  isProduction = process.env.NODE_ENV === "production",
): string {
  // M-16: Serve a strict sandboxed CSP on JSON API endpoints instead of permissive HTML CSP.
  if (pathname === "/api" || pathname.startsWith("/api/")) {
    return "default-src 'none'; sandbox";
  }

  const directives = [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline' 'unsafe-eval' https://fairtradedata.org https://challenges.cloudflare.com https://auth.privy.io https://*.privy.io https://js.hcaptcha.com https://hcaptcha.com https://*.hcaptcha.com https://maps.googleapis.com https://maps.gstatic.com https://js.stripe.com https://va.vercel-scripts.com https://vitals.vercel-insights.com",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "img-src 'self' data: blob: https:",
    "font-src 'self' data: https://fonts.gstatic.com https://fonts.reown.com https://auth.privy.io https://*.privy.io",
    "connect-src 'self' https://ftdp-node-production.up.railway.app https: wss:",
    `frame-src ${FRAME_SOURCES}`,
    "worker-src 'self' blob:",
    `child-src blob: ${FRAME_SOURCES}`,
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    ...(isProduction ? ["upgrade-insecure-requests"] : []),
    pathname.startsWith("/embed/")
      ? isProduction
        ? "frame-ancestors https:"
        : "frame-ancestors 'self' https: http://localhost:* http://127.0.0.1:*"
      : "frame-ancestors 'none'",
  ];
  return directives.join("; ");
}

export function middleware(req: NextRequest) {
  const host = req.headers.get("host")?.toLowerCase() ?? "";
  const { pathname } = req.nextUrl;
  const isProduction = process.env.NODE_ENV === "production";

  let res: NextResponse;
  if (host === MEMES_HOST && pathname === "/") {
    const url = req.nextUrl.clone();
    url.pathname = "/memes";
    res = NextResponse.rewrite(url);
  } else {
    res = NextResponse.next();
  }

  for (const [key, value] of Object.entries(BASE_SECURITY_HEADERS)) {
    res.headers.set(key, value);
  }
  if (isProduction) {
    res.headers.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  } else {
    res.headers.delete("Strict-Transport-Security");
  }

  if (pathname.startsWith("/embed/")) {
    res.headers.delete("X-Frame-Options");
  } else {
    res.headers.set("X-Frame-Options", "DENY");
  }
  res.headers.set("Content-Security-Policy", buildContentSecurityPolicy(pathname, isProduction));

  return res;
}

export const config = {
  matcher: ["/((?!_next/|favicon\\.ico$|robots\\.txt$|sitemap\\.xml$).*)"],
};
