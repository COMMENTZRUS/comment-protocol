import type { Metadata } from "next";
import localFont from "next/font/local";
import "./globals.css";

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
      </body>
    </html>
  );
}
