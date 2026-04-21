import type { Metadata } from "next";
import Link from "next/link";
import { ChromeMark, FirefoxMark, BraveMark } from "./browser-icons";
import "./download.css";

export const metadata: Metadata = {
  title: "Download — Comment Protocol",
  description:
    "Get the Comment Protocol browser extension for Chrome, Brave, or Firefox.",
};

function extUrl(kind: "chrome" | "firefox" | "brave"): string {
  const base = "https://github.com/COMMENTZRUS/comment-protocol-extensions";
  const chrome =
    process.env.NEXT_PUBLIC_EXTENSION_CHROME_WEBSTORE_URL?.trim() || base;
  const firefox =
    process.env.NEXT_PUBLIC_EXTENSION_FIREFOX_AMO_URL?.trim() || base;
  const brave =
    process.env.NEXT_PUBLIC_EXTENSION_BRAVE_WEBSTORE_URL?.trim() || chrome;
  if (kind === "firefox") return firefox;
  if (kind === "brave") return brave;
  return chrome;
}

export default function DownloadPage() {
  return (
    <main className="download-page">
      <div className="download-page__bg" aria-hidden />
      <div className="download-page__inner">
        <h1 className="download-page__title">Download Comment Protocol 💸</h1>

        <div className="download-page__browsers">
          <a
            className="download-page__tile"
            href={extUrl("chrome")}
            target="_blank"
            rel="noopener noreferrer"
          >
            <span className="download-page__icon-wrap">
              <ChromeMark />
            </span>
            Chrome
          </a>

          <a
            className="download-page__tile download-page__tile--firefox"
            href={extUrl("firefox")}
            target="_blank"
            rel="noopener noreferrer"
          >
            <span className="download-page__icon-wrap download-page__icon-wrap--firefox">
              <FirefoxMark />
            </span>
            Firefox
          </a>

          <a
            className="download-page__tile"
            href={extUrl("brave")}
            target="_blank"
            rel="noopener noreferrer"
          >
            <span className="download-page__icon-wrap">
              <BraveMark />
            </span>
            Brave
          </a>
        </div>

        <p className="download-page__sr-hint">
          Store listings go here when ready. Until then, links open the extension repo (build
          from source or load unpacked per README).{" "}
          <Link href="/privacy" className="download-page__hint-link">
            Privacy policy (draft)
          </Link>
          .
        </p>
      </div>

      <div className="download-page__back">
        <Link href="/">← commentprotocol.com</Link>
        {" · "}
        <Link href="/privacy">Privacy</Link>
      </div>
    </main>
  );
}
