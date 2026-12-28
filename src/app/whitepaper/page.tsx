import type { Metadata } from "next";
import fs from "node:fs";
import path from "node:path";
import Link from "next/link";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import "./whitepaper.css";

export const metadata: Metadata = {
  title: "Whitepaper — Comment Protocol",
  description:
    "Plain-English guide to Comment Protocol: portable comments with permanent Arweave + Solana receipts, Verifying Light Client extension, Force-Include escape hatch, daily 1% USDC Prize Pools, and RISC Zero dual-chain ZK settlement.",
};

function loadWhitepaper(): string {
  const filePath = path.join(process.cwd(), "docs/COMMENT_PROTOCOL_WHITEPAPER.md");
  return fs.readFileSync(filePath, "utf8");
}

export default function WhitepaperPage() {
  const markdown = loadWhitepaper();

  return (
    <div className="privacy-page whitepaper-page">
      <div className="privacy-page__bg" aria-hidden />
      <article className="privacy-page__inner whitepaper-page__inner">
        <Link href="/" className="whitepaper-page__back">
          ← Comment Protocol
        </Link>
        <ReactMarkdown
          remarkPlugins={[remarkGfm]}
          components={{
            table: ({ children, ...props }) => (
              <div className="whitepaper-table-wrap">
                <table {...props}>{children}</table>
              </div>
            ),
          }}
        >
          {markdown}
        </ReactMarkdown>
      </article>
    </div>
  );
}
