import type { Metadata } from "next";
import Link from "next/link";
import "./download.css";

export const metadata: Metadata = {
  title: "Download — Comment Protocol",
  description:
    "Get the Comment Protocol Light Node browser extension for Chrome, Brave, or Firefox — 1-click commenting, local Solana & Arweave verification, and daily USDC prize pools.",
};

/** Published store URLs (still overridable via env vars). */
const DEFAULT_CHROME_WEBSTORE_URL =
  "https://chromewebstore.google.com/detail/comment-protocol/illecjalkjnggloldjbachhcaheclmjn";
const DEFAULT_FIREFOX_AMO_URL =
  "https://addons.mozilla.org/en-US/firefox/addon/comment-protocol-extenstion/";

function extUrl(kind: "chrome" | "firefox" | "brave"): string {
  const chrome =
    process.env.NEXT_PUBLIC_EXTENSION_CHROME_WEBSTORE_URL?.trim() ||
    DEFAULT_CHROME_WEBSTORE_URL;
  const firefox =
    process.env.NEXT_PUBLIC_EXTENSION_FIREFOX_AMO_URL?.trim() ||
    DEFAULT_FIREFOX_AMO_URL;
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

        <p className="download-page__lightnode">
          <strong className="download-page__lightnode-lead">
            🛰️ Built-In Light Node — Your Browser Helps Secure the Network:
          </strong>{" "}
          Comment Protocol isn&apos;t just a universal comment sidebar — every install doubles as
          a lightweight verification node right inside your browser. As you browse, it quietly
          checks every comment&apos;s cryptographic signature, verifies Merkle proofs locally
          against <strong>Solana</strong> and permanent <strong>Arweave</strong> storage, and runs
          a <strong>Censorship Watchdog</strong> so no server can secretly edit or drop a post —
          all with 1-click commenting, voting, and daily <strong>USDC</strong> rewards with zero
          wallet popups.
        </p>

        <div className="download-page__browsers">
          <div className="download-page__col">
            <div className="download-page__icon-wrap" aria-hidden>
              <img
                className="download-page__browser-img"
                src="/download/chrome.svg"
                alt=""
                width={48}
                height={48}
                decoding="async"
              />
            </div>
            <span className="download-page__browser-label">Chrome</span>
            <a
              className="download-page__dl-btn"
              href={extUrl("chrome")}
              target="_blank"
              rel="noopener noreferrer"
            >
              Download
            </a>
          </div>

          <div className="download-page__col download-page__col--firefox">
            <div
              className="download-page__icon-wrap download-page__icon-wrap--firefox"
              aria-hidden
            >
              <img
                className="download-page__browser-img download-page__browser-img--firefox"
                src="/download/firefox.svg"
                alt=""
                width={56}
                height={56}
                decoding="async"
              />
            </div>
            <span className="download-page__browser-label">Firefox</span>
            <a
              className="download-page__dl-btn"
              href={extUrl("firefox")}
              target="_blank"
              rel="noopener noreferrer"
            >
              Download
            </a>
          </div>

          <div className="download-page__col">
            <div className="download-page__icon-wrap" aria-hidden>
              <img
                className="download-page__browser-img"
                src="/download/brave.svg"
                alt=""
                width={48}
                height={48}
                decoding="async"
              />
            </div>
            <span className="download-page__browser-label">Brave</span>
            <a
              className="download-page__dl-btn"
              href={extUrl("brave")}
              target="_blank"
              rel="noopener noreferrer"
            >
              Download
            </a>
          </div>
        </div>

        <p className="download-page__sr-hint">
          Each <strong>Download</strong> opens the official browser extension store listing.{" "}
          <strong>Chrome, Brave, and Edge</strong> use the browser <strong>side panel</strong> (press{" "}
          <code>Alt+C</code> to toggle); <strong>Firefox</strong> uses the extension{" "}
          <strong>sidebar</strong> (same UI).{" "}
          <Link href="/privacy" className="download-page__hint-link">
            Privacy policy
          </Link>
          .
        </p>

        <p className="download-page__tm">
          Chrome and the Chrome logo are trademarks of Google LLC. Firefox and the Firefox logo are
          trademarks of the Mozilla Foundation. Brave and the Brave logo are trademarks of Brave
          Software, Inc. Use does not imply endorsement.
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
