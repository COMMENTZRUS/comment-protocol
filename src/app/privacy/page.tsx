import type { Metadata } from "next";
import Link from "next/link";
import "./privacy.css";

export const metadata: Metadata = {
  title: "Privacy Policy (draft) — Comment Protocol",
  description:
    "Draft privacy policy for Comment Protocol web services and browser extension.",
};

export default function PrivacyPage() {
  return (
    <div className="privacy-page">
      <div className="privacy-page__bg" aria-hidden />
      <article className="privacy-page__inner">
        <p className="privacy-page__banner">
          <strong>Draft.</strong> This page is a working privacy description for engineering
          and store listings. It is <strong>not legal advice</strong>. Have qualified counsel
          review before you rely on it for compliance, contracts, or regulatory filings.
        </p>

        <p className="privacy-page__meta">
          URL: <strong>https://commentprotocol.com/privacy</strong>
          <br />
          Last updated: <time dateTime="2026-04-22">22 April 2026</time>
        </p>

        <h1>Privacy policy (draft)</h1>

        <h2>Who we are</h2>
        <p>
          “Comment Protocol,” “we,” and “us” refer to the operators of the website at{" "}
          <a href="https://commentprotocol.com">commentprotocol.com</a> (the “Site”) and
          related browser extensions published by the project (the “Extension”). The Site and
          Extension together are the “Services.”
        </p>

        <h2>What the Services do</h2>
        <p>
          The Services let signed-in users read and write public comments tied to topics such as
          internet domains and other supported contexts. The Extension shows a single comment
          thread for the page open in your active browser tab and talks to the same backend as
          the Site.
        </p>

        <h2>Information we collect</h2>
        <ul>
          <li>
            <strong>Account and identity.</strong> We use{" "}
            <a href="https://www.privy.io/" rel="noopener noreferrer">
              Privy
            </a>{" "}
            for authentication (for example wallet, email, or social sign-in, depending on
            configuration). Privy processes credentials and session tokens according to its own
            policies. We receive identifiers needed to recognize your account (such as a Privy
            user id) and may store a public display name you choose for comments.
          </li>
          <li>
            <strong>Content you submit.</strong> Comments you post, votes, and related metadata are
            stored in our databases and are generally visible to other users as part of the
            product.
          </li>
          <li>
            <strong>Technical and usage data.</strong> Like most hosted sites, our infrastructure
            (for example hosting on{" "}
            <a href="https://vercel.com/legal/privacy-policy" rel="noopener noreferrer">
              Vercel
            </a>
            ) may log requests, IP addresses, user agents, timestamps, and error diagnostics for
            security and reliability.
          </li>
          <li>
            <strong>Extension — active tab.</strong> The Extension reads the active tab&apos;s URL
            in your browser to decide which thread to show and to label the UI. That URL is used
            in the Extension and sent to our APIs as needed (for example, to derive the site
            hostname for domain threads). We do not sell this as a separate “browsing history”
            product; it is part of operating the commenting feature you asked to use.
          </li>
          <li>
            <strong>Optional maps or third-party APIs.</strong> If you use features that call
            external providers (for example map or market data), those providers may process
            requests under their own terms. We configure keys and referrers as appropriate for
            production.
          </li>
        </ul>

        <h2>Cookies, local storage, and similar technologies</h2>
        <p>
          The Site and Privy flows may use cookies or browser storage to keep you signed in and to
          protect sessions. The Extension uses the storage APIs available to browser extensions for
          the same purpose. You can clear extension data from your browser&apos;s extension
          settings.
        </p>

        <h2>Why we use this information</h2>
        <p>We use the data above to:</p>
        <ul>
          <li>Provide, secure, and improve the Services;</li>
          <li>Authenticate users and prevent abuse;</li>
          <li>Display public comments and related features;</li>
          <li>Comply with law and enforce our terms when needed.</li>
        </ul>

        <h2>Sharing</h2>
        <p>
          We use service providers (such as hosting, database, authentication, and optionally
          analytics or error reporting) who process data on our behalf under agreements. Public
          content you post is visible to other users as designed. We do not sell your personal
          information in the common “data broker” sense; if we ever use advertising partners that
          trigger sale/opt-out rules in your jurisdiction, we will update this policy and controls
          accordingly.
        </p>

        <h2>Retention</h2>
        <p>
          We keep account and comment data while your account exists and as needed for the
          Services. Logs and backups may be retained for a limited period according to provider
          defaults and our operational needs. You may ask us about deletion where applicable law
          requires it, subject to legitimate interests such as fraud prevention and legal holds.
        </p>

        <h2>Your choices and rights</h2>
        <p>
          Depending on where you live, you may have rights to access, correct, delete, export, or
          restrict certain processing of your personal data, or to object to certain uses. To
          exercise these rights, contact us using the email or form we publish for support (see
          below). We may need to verify your request.
        </p>

        <h2>Children</h2>
        <p>
          The Services are not directed at children under 13 (or the age required in your
          jurisdiction). If you believe we have collected a child&apos;s data in error, contact us
          and we will take appropriate steps.
        </p>

        <h2>International transfers</h2>
        <p>
          We may process data in the United States and other countries where we or our providers
          operate. Where required, we rely on appropriate safeguards for cross-border transfers.
        </p>

        <h2>Changes to this policy</h2>
        <p>
          We will update this page when practices change. The “Last updated” date at the top will
          change; for material changes we may also post a notice on the Site or Extension listing.
        </p>

        <h2>Contact</h2>
        <p>
          For privacy questions or requests, contact the team at the support channel published on
          the Site (for example a support email or form). Until a dedicated address is published,
          you may use project contacts listed on the{" "}
          <a
            href="https://github.com/COMMENTZRUS/comment-protocol"
            rel="noopener noreferrer"
          >
            Comment Protocol GitHub organization
          </a>
          .
        </p>

        <footer className="privacy-page__footer">
          <p style={{ margin: 0 }}>
            <Link href="/">← Home</Link>
            {" · "}
            <Link href="/download">Extension download</Link>
          </p>
        </footer>
      </article>
    </div>
  );
}
