import type { Metadata } from "next";
import localFont from "next/font/local";
import { Analytics } from "@vercel/analytics/next";
import { Providers } from "@/components/providers";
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
    "Comment Protocol landing with Privy authentication, deployable on Vercel.",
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
        <Providers>{children}</Providers>
        <Analytics />
      </body>
    </html>
  );
}
