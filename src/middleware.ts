import { NextResponse, type NextRequest } from "next/server";

const MEMES_HOST = "memes.commentprotocol.com";

const BASE_SECURITY_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
};

const FRAME_SOURCES =
  "'self' https://auth.privy.io https://*.privy.io https://verify.walletconnect.com https://verify.walletconnect.org https://secure.walletconnect.com https://secure.walletconnect.org https://secure-mobile.walletconnect.com https://secure-mobile.walletconnect.org https://keys.coinbase.com https://challenges.cloudflare.com https://hcaptcha.com https://*.hcaptcha.com https://js.stripe.com https://hooks.stripe.com https://checkout.stripe.com https://m.stripe.network https://id.worldcoin.org https://www.youtube.com https://www.youtube-nocookie.com https://player.vimeo.com https://open.spotify.com https://w.soundcloud.com";

const BASE_CONNECT_SOURCES = [
  "'self'",
  "https://ftdp-node-production.up.railway.app",
  "https://fairtradedata.org",
  "https://topnews-api-production.up.railway.app",
  "https://commentprotocol.com",
  "https://www.commentprotocol.com",
  "https://auth.privy.io",
  "https://*.privy.io",
  "wss://*.privy.io",
  "https://api.privy.io",
  "https://*.walletconnect.com",
  "https://*.walletconnect.org",
  "wss://*.walletconnect.com",
  "wss://*.walletconnect.org",
  "https://*.reown.com",
  "wss://*.reown.com",
  "https://keys.coinbase.com",
  "https://*.coinbase.com",
  "wss://*.walletlink.org",
  "https://api.mainnet-beta.solana.com",
  "wss://api.mainnet-beta.solana.com",
  "https://api.devnet.solana.com",
  "wss://api.devnet.solana.com",
  "https://*.helius-rpc.com",
  "wss://*.helius-rpc.com",
  "https://*.quiknode.pro",
  "wss://*.quiknode.pro",
  "https://*.alchemy.com",
  "wss://*.alchemy.com",
  "https://*.infura.io",
  "wss://*.infura.io",
  "https://*.ankr.com",
  "https://cloudflare-eth.com",
  "https://eth.llamarpc.com",
  "https://mainnet.base.org",
  "https://arweave.net",
  "https://*.arweave.net",
  "https://ar-io.dev",
  "https://gateway.pinata.cloud",
  "https://cloudflare-ipfs.com",
  "https://ipfs.io",
  "https://challenges.cloudflare.com",
  "https://hcaptcha.com",
  "https://*.hcaptcha.com",
  "https://api.stripe.com",
  "https://m.stripe.network",
  "https://maps.googleapis.com",
  "https://maps.gstatic.com",
  "https://bridge.worldcoin.org",
  "https://id.worldcoin.org",
  "https://vitals.vercel-insights.com",
  "https://va.vercel-scripts.com",
];

function buildConnectSources(isProduction: boolean): string {
  const sources = new Set<string>(BASE_CONNECT_SOURCES);
  const envUrls = [
    process.env.NEXT_PUBLIC_SOLANA_RPC_URL,
    process.env.NEXT_PUBLIC_ETH_RPC_URL,
    process.env.NEXT_PUBLIC_TOPNEWS_API_URL,
    process.env.NEXT_PUBLIC_INDEXER_URL,
    ...(process.env.NEXT_PUBLIC_CSP_CONNECT_ORIGINS ?? "").split(","),
  ];
  for (const raw of envUrls) {
    const trimmed = raw?.trim();
    if (!trimmed) continue;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === "https:" || parsed.protocol === "wss:") {
        sources.add(parsed.origin);
        if (parsed.protocol === "https:") {
          sources.add(`wss://${parsed.host}`);
        }
      }
    } catch {
      // Ignore malformed optional env URLs
    }
  }
  if (!isProduction) {
    sources.add("http://localhost:*");
    sources.add("ws://localhost:*");
    sources.add("http://127.0.0.1:*");
    sources.add("ws://127.0.0.1:*");
  }
  return Array.from(sources).join(" ");
}

export function buildContentSecurityPolicy(
  pathname: string,
  isProduction = process.env.NODE_ENV === "production",
): string {
  // M-16: Serve a strict sandboxed CSP on JSON API endpoints instead of permissive HTML CSP.
  if (pathname === "/api" || pathname.startsWith("/api/")) {
    return "default-src 'none'; sandbox";
  }

  // H-19 & H-20: Drop 'unsafe-eval' in production (keep only for dev HMR/React Refresh)
  // and drop third-party fairtradedata.org script-src now that FTDP is self-hosted under 'self' with SRI.
  const scriptSrc = [
    "'self'",
    "'unsafe-inline'",
    ...(!isProduction ? ["'unsafe-eval'"] : []),
    "https://challenges.cloudflare.com",
    "https://auth.privy.io",
    "https://*.privy.io",
    "https://js.hcaptcha.com",
    "https://hcaptcha.com",
    "https://*.hcaptcha.com",
    "https://maps.googleapis.com",
    "https://maps.gstatic.com",
    "https://js.stripe.com",
    "https://va.vercel-scripts.com",
    "https://vitals.vercel-insights.com",
  ].join(" ");

  const directives = [
    "default-src 'self'",
    `script-src ${scriptSrc}`,
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "img-src 'self' data: blob: https:",
    "font-src 'self' data: https://fonts.gstatic.com https://fonts.reown.com https://auth.privy.io https://*.privy.io",
    `connect-src ${buildConnectSources(isProduction)}`,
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
