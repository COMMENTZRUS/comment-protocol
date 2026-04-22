import type { Metadata } from "next";
import { Providers } from "@/components/providers";
import "./globals.css";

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
    <html lang="en" className="h-full antialiased">
      <body className="min-h-full font-sans">
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
