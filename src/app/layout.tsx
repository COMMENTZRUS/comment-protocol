import type { Metadata } from "next";
import localFont from "next/font/local";
import Script from "next/script";
import "./globals.css";

const ftdpInitConfig = {
  endpoint: "https://ftdp-node-production.up.railway.app",
  deploymentId:
    process.env.NEXT_PUBLIC_FTDP_DEPLOYMENT_ID?.trim() ||
    "0x5c384abf198ff4c94867dfafe0c12ba37b37a5adf67490994eb50a725d58d1a5",
  namespace: "commentprotocol.com",
  consentFlags: "11",
  payoutRail: "solana-usdc",
  contributorSolanaWallet:
    process.env.NEXT_PUBLIC_FTDP_CONTRIBUTOR_WALLET?.trim() ||
    process.env.NEXT_PUBLIC_SOLANA_FEE_ADDRESS?.trim() ||
    "dga7yi2pqYoMghGa21GrikdGiHNXZirx9gKSHfGRFmr",
  autoCapture: {
    pageViews: true,
    clicks: true,
    scrollDepth: true,
    forms: true,
    cookies: true,
  },
  compliance: {
    plan: "free-community",
    policyVersion: "2026-04",
    jurisdiction: "AUTO",
    defaultListSlug: "default-contacts",
  },
};

const ftdpInitInlineScript = `(function initFtdp(attempt){if(typeof window==="undefined")return;if(typeof window.FTDP==="undefined"||typeof window.FTDP.init!=="function"){if(attempt<40)setTimeout(function(){initFtdp(attempt+1);},100);return;}window.FTDP.init(${JSON.stringify(ftdpInitConfig)});})(0);`;

const comicRelief = localFont({
  src: [
    {
      path: "./fonts/comic-relief-400.woff2",
      weight: "400",
      style: "normal",
    },
    {
      path: "./fonts/comic-relief-700.woff2",
      weight: "700",
      style: "normal",
    },
  ],
  display: "swap",
  variable: "--font-comic-relief",
});

export const metadata: Metadata = {
  title: "Comment Protocol – A Universal Comment Layer for the Universe",
  description:
    "A universal, censorship-resistant comment layer for any website, place, market, podcast, or transaction — with daily USDC prize pools and cryptographic receipts.",
  icons: {
    icon: [{ url: "/comment-icon.svg", type: "image/svg+xml" }],
    shortcut: ["/comment-icon.svg"],
    apple: ["/comment-icon.svg"],
  },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" className={`h-full antialiased ${comicRelief.variable}`}>
      <body className="min-h-full font-sans">
        {children}
        <Script
          src="https://fairtradedata.org/sdk/ftdp-snippet.js"
          strategy="afterInteractive"
        />
        <Script id="ftdp-init" strategy="afterInteractive">
          {ftdpInitInlineScript}
        </Script>
      </body>
    </html>
  );
}
