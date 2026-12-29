import type { Metadata } from "next";
import Link from "next/link";
import "./privacy.css";

export const metadata: Metadata = {
  title: "Privacy Policy — Comment Protocol",
  description:
    "How Comment Protocol collects, uses, and shares information for commentprotocol.com and the browser extension.",
};

export default function PrivacyPage() {
  return (
    <div className="privacy-page">
      <div className="privacy-page__bg" aria-hidden />
      <article className="privacy-page__inner">
        <p className="privacy-page__meta">
          <strong>Comment Protocol — Unstoppable Code LLC</strong>
          <br />
          Site: <a href="https://commentprotocol.com">https://commentprotocol.com</a>
          <br />
          Last updated: <time dateTime="2026-12-29">29 December 2026</time>
        </p>

        <h1>Privacy Policy</h1>
        <p>
          This Privacy Policy describes how <strong>Unstoppable Code LLC</strong>, a Wyoming limited
          liability company operating Comment Protocol (“<strong>we</strong>,” “<strong>us</strong>,”
          or “<strong>our</strong>”), handles information when you use our website at{" "}
          <a href="https://commentprotocol.com">commentprotocol.com</a> (the “<strong>Site</strong>
          ”) and our open-source browser extension that connects to the same services (the “
          <strong>Extension</strong>”). Together, the Site and Extension are the “
          <strong>Services</strong>.”
        </p>
        <p>
          If you do not agree with this policy or our <Link href="/terms">Terms of Service</Link>,
          please do not use the Services. We may update this page from time to time; the “Last
          updated” date above will change when we do.
        </p>

        <h2>1. Who is responsible</h2>
        <p>
          The Services are operated by <strong>Unstoppable Code LLC</strong>, a Wyoming limited
          liability company (publishing open-source repositories under the{" "}
          <a href="https://github.com/COMMENTZRUS" rel="noopener noreferrer">
            COMMENTZRUS
          </a>{" "}
          GitHub organization). For privacy requests, contact us using the details at the end of
          this policy.
        </p>

        <h2>2. What the Services do</h2>
        <p>
          The Services let people read and post <strong>public comments</strong> and related
          content in several contexts—for example internet <strong>domains</strong>,{" "}
          <strong>memes</strong>, <strong>map places</strong>, <strong>astronomical objects</strong>,{" "}
          <strong>prediction-market listings</strong>, and <strong>on-chain transactions</strong>
          —depending on which parts of the product you use. The Extension shows a comment thread for
          the site associated with your <strong>active browser tab</strong> and uses the same
          backend APIs as the Site.
        </p>

        <h2>3. Information we collect</h2>
        <h3>3.1 Account and profile</h3>
        <ul>
          <li>
            <strong>Authentication.</strong> We use{" "}
            <a href="https://www.privy.io/" rel="noopener noreferrer">
              Privy
            </a>{" "}
            to sign you in (for example with a wallet, email, or social login, depending on how the
            app is configured). Privy processes login credentials and issues session tokens. Their
            practices are described in{" "}
            <a href="https://privy.io/privacy" rel="noopener noreferrer">
              Privy’s privacy policy
            </a>
            .
          </li>
          <li>
            <strong>Identifiers we store.</strong> When you authenticate, we create or update a
            user record tied to a Privy identifier and may store a <strong>public username</strong>{" "}
            you choose, a <strong>karma</strong> score used in the product, and timestamps.
          </li>
        </ul>

        <h3>3.2 Content you submit (public by design)</h3>
        <ul>
          <li>
            <strong>Comments and votes.</strong> Text you post, votes on comments, and metadata
            (such as time of submission and threading) are stored in our database and are visible to
            other users as part of the Services.
          </li>
          <li>
            <strong>Memes.</strong> If you submit memes, we store a title, a link to an image (
            <code>imageUrl</code>), and may store an optional <strong>wallet address</strong> you
            associate with the submission. Images may be hosted by us or by third-party URLs you
            supply, depending on the link you provide.
          </li>
          <li>
            <strong>Prize Pools, on-chain anchoring &amp; tax compliance.</strong> When you fund a
            Prize Pool, mint a domain, tip, or claim USDC rewards, we record public Solana and/or
            Ethereum wallet addresses, transaction hashes, and payout history. Comments, signed
            actions, reputation snapshots, and daily Top-30 tally receipts are archived permanently
            to <strong>Arweave</strong> (via ArDrive Turbo) alongside <strong>IPFS</strong> and
            anchored to public blockchains (such as Solana). Where required for legal, sanctions
            (OFAC), or tax compliance (such as IRS Form W-9 / W-8BEN and Form 1099-MISC reporting),
            we may request and retain identity and tax documentation.
          </li>
          <li>
            <strong>Proof of Humanity verification (Humanity Protocol &amp; Gitcoin Passport).</strong>{" "}
            If you choose to verify uniqueness for Prize Pool eligibility or profile badges:
            <ul>
              <li>
                <strong>Humanity Protocol:</strong> Verification uses OAuth with{" "}
                <a href="https://www.humanity.org/" rel="noopener noreferrer">
                  Humanity Protocol
                </a>
                . We store only the verification outcome (such as verified status, an app-scoped
                pseudonymous identifier, and verification/expiration timestamps). We never receive
                or store raw biometric palm images; biometric processing is handled solely by
                Humanity Protocol under their privacy policy.
              </li>
              <li>
                <strong>Gitcoin Passport:</strong> Verification checks your linked Ethereum wallet
                address against the{" "}
                <a href="https://passport.xyz/" rel="noopener noreferrer">
                  Gitcoin Passport
                </a>{" "}
                API to record your uniqueness score, pass status, and expiration timestamp.
              </li>
            </ul>
          </li>
        </ul>

        <h3>3.3 Extension: active tab URL &amp; FTDP Zero-PII Data Union streaming</h3>
        <p>
          The Extension reads the <strong>URL of your active tab</strong> so it can show the
          correct discussion and label the UI. Domain-level threads use the{" "}
          <strong>hostname</strong> derived from that URL when calling our APIs (for example to
          load comments for <code>example.com</code>).
        </p>
        <p>
          In addition, the Extension runs a local, fail-closed <strong>zero-PII firewall</strong>{" "}
          and streams anonymized, differentially private coarse topic and intent buckets using{" "}
          <strong>Edge Local Differential Privacy (k-RR, &epsilon; = 3.0)</strong> to the{" "}
          <strong>Fair Trade Data Protocol (FTDP) Data Unions</strong> hosted at{" "}
          <code>ftdp-node-production.up.railway.app</code> — including{" "}
          <code>ftdp-panorama-behavioral-ad-union</code>,{" "}
          <code>du_ecommerce_shopping_intent</code>, <code>du_ai_training_verified</code>,{" "}
          <code>du_topnews_crypto_pulse</code>, and <code>du_ugc_creator_trends</code>.
        </p>
        <ul>
          <li>
            <strong>Strict Zero-PII guarantees:</strong> The local firewall blocks sensitive
            categories (banking, healthcare, email, authentication, crypto wallets, government,
            cloud documents, adult sites, localhost/private networks, and incognito/private tabs).
            The Extension collects <strong>zero keystrokes</strong>,{" "}
            <strong>zero form inputs</strong>, <strong>zero cookies</strong>, and{" "}
            <strong>zero raw URLs or page titles</strong> are ever stored or transmitted to FTDP.
          </li>
          <li>
            <strong>Ephemeral rotation:</strong> Batches are tagged only with a{" "}
            <strong>6-hour rotating ephemeral node ID</strong> that is unlinked from your account,
            wallet address, or browsing history.
          </li>
          <li>
            <strong>Your control:</strong> FTDP Data Union streaming is enabled by default to help
            fund open-web publishers (96.5% publisher share / 3.5% foundation) and can be disabled
            or re-enabled at any time in your{" "}
            <Link href="/profile">Account Settings (/profile)</Link>, which pauses streaming and
            clears queued batches.
          </li>
        </ul>

        <h3>3.4 Technical, security, and operations data</h3>
        <ul>
          <li>
            <strong>Server and edge logs.</strong> Our hosting provider and related infrastructure
            may log data such as IP address, request path, user agent, timestamps, and error
            diagnostics for security, debugging, and reliability.
          </li>
          <li>
            <strong>Caching.</strong> We may use an in-memory or hosted cache (for example Redis) to
            store short-lived counters or similar operational values.
          </li>
          <li>
            <strong>Cookies and local storage.</strong> The Site and Privy may use cookies or
            browser storage to maintain sessions. The Extension uses extension storage APIs for
            authentication state as allowed by your browser.
          </li>
        </ul>

        <h3>3.5 Third-party features on the Site</h3>
        <p>
          Some features load data or scripts from other providers when you use them—for example{" "}
          <strong>interactive maps</strong> may rely on Google Maps when a map API key is
          configured. Those providers receive requests needed to render the feature and process data
          under their own terms and policies (for example{" "}
          <a
            href="https://policies.google.com/privacy"
            rel="noopener noreferrer"
          >
            Google’s Privacy Policy
          </a>
          ). Other integrations (such as public market or catalog APIs) similarly receive the
          parameters needed to return results you request.
        </p>

        <h2>4. How we use information</h2>
        <p>We use the information above to:</p>
        <ul>
          <li>Provide, operate, and improve the Services;</li>
          <li>Authenticate users, prevent abuse, and protect security;</li>
          <li>Display public threads, leaderboards, and related product features;</li>
          <li>Comply with law and respond to lawful requests where required.</li>
        </ul>

        <h2>5. Legal bases (EEA, UK, and similar regions)</h2>
        <p>
          Where laws such as the GDPR apply, we rely on appropriate bases including{" "}
          <strong>performance of a contract</strong> (providing the Services you ask for),{" "}
          <strong>legitimate interests</strong> (securing and improving the Services, fraud
          prevention), and, where required, <strong>consent</strong> (for example for certain
          optional communications or non-essential cookies if we add them).
        </p>

        <h2>6. Sharing and subprocessors</h2>
        <p>
          We share information with <strong>service providers</strong> and decentralized
          infrastructure networks that help us run the Services—for example <strong>Privy</strong>{" "}
          (authentication), <strong>Vercel</strong> (or comparable hosting for the Site and APIs),{" "}
          <strong>database</strong> and <strong>caching</strong> vendors, permanent storage and
          anchoring networks (<strong>Arweave / ArDrive Turbo</strong>, <strong>IPFS / Pinata</strong>,
          and <strong>Solana</strong> / <strong>Ethereum</strong> RPC providers), and optional
          Proof of Humanity providers you invoke (<strong>Humanity Protocol</strong> and{" "}
          <strong>Gitcoin Passport</strong>). Service providers process data on our instructions
          and under contractual obligations appropriate to their role; decentralized storage and
          blockchains are public networks.
        </p>
        <p>
          <strong>Public content</strong> you post is visible to other users and may be accessed
          through our APIs or pages as designed. Except for the anonymous, Edge-LDP zero-PII
          coarse topic buckets described in Section 3.3 (which you may turn off at any time in{" "}
          <Link href="/profile">/profile</Link>), we do not sell or share your browsing history or
          personal information with data brokers.
        </p>

        <h2>7. Retention &amp; On-Chain Immutability</h2>
        <p>
          We retain account, payout, and content data for as long as needed to provide the Services
          and for legitimate operational, tax, and legal compliance purposes (for example backups,
          IRS recordkeeping, and dispute resolution). Server logs are kept for limited periods
          according to provider defaults and our configuration. You may request deletion of
          off-chain personal data where applicable law gives you that right, subject to legal
          exceptions.{" "}
          <strong>
            Please note that public blockchain transactions, wallet addresses, Merkle roots,
            Arweave permanent archives, and IPFS-pinned records are permanent by design and cannot
            be erased or modified
          </strong>{" "}
          even if content is hidden in our interface.
        </p>

        <h2>8. Security</h2>
        <p>
          We use reasonable technical and organizational measures appropriate to the nature of the
          Services. No method of transmission or storage is completely secure; we cannot guarantee
          absolute security.
        </p>

        <h2>9. Your choices and rights</h2>
        <p>
          Depending on where you live, you may have rights to <strong>access</strong>,{" "}
          <strong>correct</strong>, <strong>delete</strong>, or <strong>export</strong> certain
          personal data, or to <strong>object</strong> to or <strong>restrict</strong> certain
          processing. You may also have the right to lodge a complaint with a supervisory authority.
          To exercise rights, contact us as below. We may need to verify your identity before
          fulfilling a request.
        </p>
        <p>
          <strong>California residents:</strong> California law may grant you additional rights
          (including to know, delete, and correct personal information, and to opt out of certain
          “sales” or “sharing”). We describe categories of data we collect in sections 3–4 above.
        </p>

        <h2>10. Children</h2>
        <p>
          The Services are not directed at children under <strong>13</strong> (or the minimum age
          required in your jurisdiction). We do not knowingly collect personal information from
          children. If you believe we have collected such information, contact us and we will take
          appropriate steps to delete it.
        </p>

        <h2>11. International transfers</h2>
        <p>
          We may process and store information in the <strong>United States</strong> and other
          countries where we or our providers operate. If we transfer personal data from the EEA,
          UK, or Switzerland, we use appropriate safeguards where required by law.
        </p>

        <h2>12. Changes to this policy</h2>
        <p>
          We may update this Privacy Policy to reflect changes to our practices or legal
          requirements. We will revise the “Last updated” date and, where changes are material, we
          may provide additional notice (for example on the Site or in release notes).
        </p>

        <h2>13. Contact</h2>
        <p>
          For privacy, data-subject, or legal requests, contact{" "}
          <strong>Unstoppable Code LLC</strong> at{" "}
          <a href="mailto:hello@unstoppablecode.com">hello@unstoppablecode.com</a>, or open an issue
          on our public repositories:
        </p>
        <ul>
          <li>
            <a href="https://github.com/COMMENTZRUS/comment-protocol/issues" rel="noopener noreferrer">
              Site and API — GitHub issues
            </a>
          </li>
          <li>
            <a
              href="https://github.com/COMMENTZRUS/comment-protocol-extensions/issues"
              rel="noopener noreferrer"
            >
              Browser extension — GitHub issues
            </a>
          </li>
        </ul>

        <h2>14. Third-party trademarks</h2>
        <p>
          Chrome and the Chrome logo are trademarks of Google LLC. Firefox and the Firefox logo are
          trademarks of the Mozilla Foundation. Brave and the Brave logo are trademarks of Brave
          Software, Inc. Use does not imply endorsement.
        </p>

        <footer className="privacy-page__footer">
          <p style={{ margin: 0 }}>
            <Link href="/">← Home</Link>
            {" · "}
            <Link href="/terms">Terms of Service</Link>
            {" · "}
            <Link href="/terms#prize-pools">Prize Pool Rules</Link>
            {" · "}
            <Link href="/download">Extension download</Link>
          </p>
        </footer>
      </article>
    </div>
  );
}
