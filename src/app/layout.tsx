import type { Metadata } from "next";
import { Providers } from "@/components/providers";
import "./globals.css";

export const metadata: Metadata = {
  title: "Comment Protocol",
  description:
    "A universal comment layer for the web — domain threads, shared pools, Privy auth.",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" className="h-full antialiased">
      <body className="cp-sky min-h-full font-sans text-zinc-100">
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
