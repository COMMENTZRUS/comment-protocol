import type { Metadata } from "next";
import Link from "next/link";
import "../privacy/privacy.css";

export const metadata: Metadata = {
  title: "Terms of Service & Prize Pool Rules — Comment Protocol",
  description:
    "Terms of Service, Official Prize Pool Rules, NFT & Protocol Fee Disclosures, and DMCA Policy for Comment Protocol, operated by Unstoppable Code LLC.",
};

export default function TermsPage() {
  return (
    <div className="privacy-page">
      <div className="privacy-page__bg" aria-hidden />
      <article className="privacy-page__inner">
        <p className="privacy-page__meta">
          <strong>Comment Protocol — Unstoppable Code LLC</strong>
          <br />
          Site: <a href="https://commentprotocol.com">https://commentprotocol.com</a>
          <br />
          Last updated: <time dateTime="2026-12-15">15 December 2026</time>
        </p>

        <h1>Terms of Service &amp; Official Prize Pool Rules</h1>
        <p>
          These Terms of Service (the “<strong>Terms</strong>”) form a binding agreement between
          you and <strong>Unstoppable Code LLC</strong>, a Wyoming limited liability company (“
          <strong>Unstoppable Code</strong>,” “<strong>we</strong>,” “<strong>us</strong>,” or “
          <strong>our</strong>”), governing your access to and use of{" "}
          <a href="https://commentprotocol.com">commentprotocol.com</a>, our APIs, smart contract
          interfaces, and our browser extensions (together, the “<strong>Services</strong>”).
        </p>
        <p>
          By accessing or using the Services, connecting a wallet, posting content, funding a prize
          pool, or claiming rewards, you agree to these Terms and our{" "}
          <Link href="/privacy">Privacy Policy</Link>. If you do not agree, do not use the Services.
        </p>

        <h2>1. Eligibility &amp; Sanctions Compliance</h2>
        <ul>
          <li>
            <strong>Minimum age.</strong> You must be at least <strong>13 years old</strong> to
            browse or post comments, and at least <strong>18 years old</strong> (or the age of
            majority in your jurisdiction) to fund prize pools, connect payment wallets, mint
            domains, or claim USDC rewards.
          </li>
          <li>
            <strong>Sanctions &amp; restricted jurisdictions.</strong> You represent and warrant
            that you are not located in, organized in, or a resident of any country or territory
            subject to comprehensive U.S. Office of Foreign Assets Control (“<strong>OFAC</strong>”)
            sanctions, and that neither you nor any wallet address you use appears on the OFAC
            Specially Designated Nationals (“<strong>SDN</strong>”) list or any similar restricted
            party list. We may block wallets, IP addresses, or claims to comply with applicable law.
          </li>
          <li>
            <strong>Void where prohibited.</strong> Participation in Prize Pools is void where
            prohibited or restricted by law. You are responsible for confirming that your use of
            digital assets and participation in skill-based reward pools is lawful in your
            jurisdiction.
          </li>
        </ul>

        <h2>2. Accounts, Wallets &amp; Self-Custody</h2>
        <p>
          Authentication is provided via{" "}
          <a href="https://www.privy.io/" rel="noopener noreferrer">
            Privy
          </a>{" "}
          and supported Solana and Ethereum wallets. You are solely responsible for safeguarding
          your login credentials, seed phrases, private keys, and linked wallets. Blockchain
          transactions are irreversible; we cannot recover lost keys, reverse transfers sent to an
          incorrect address, or reimburse network gas fees.
        </p>

        <h2 id="prize-pools">3. Prize Pools &amp; Official Skill-Contest Rules</h2>
        <p>
          Comment Protocol operates skill- and merit-based community reward pools (“
          <strong>Prize Pools</strong>”) for domains, web pages, memes, places, markets, podcasts,
          stars, on-chain transactions, and discussion topics.
        </p>
        <ul>
          <li>
            <strong>NO PURCHASE NECESSARY TO COMPETE.</strong> Posting comments, receiving
            upvotes/karma, and qualifying for standard Comment Protocol Prize Pool distributions is{" "}
            <strong>free</strong>. Purchasing an NFT, minting a domain, or funding a Prize Pool is{" "}
            <strong>not required</strong> to enter or win, and does not guarantee or improve your
            ranking.
          </li>
          <li>
            <strong>Daily Window &amp; Distribution Formula.</strong> Each daily epoch runs for 24
            hours ending at <strong>08:00 UTC (3:00 AM EST / Midnight PST)</strong>. Once a Prize
            Pool holds at least <strong>$1.00 USDC</strong>, the system distributes{" "}
            <strong>1.00% (100 bps)</strong> of the active pool balance per day (unless a pool’s
            on-chain <code>daily_bps</code> parameter is adjusted as described below).
          </li>
          <li>
            <strong>Top-30 Equal Split &amp; Unfilled Slots.</strong> The daily distribution budget
            is divided into up to <strong>30 equal slots</strong> (1/30th of the daily budget per
            ranked contributor) awarded to the Top 30 eligible commenters with positive net score
            for that topic during the epoch. If fewer than 30 eligible commenters qualify, each
            qualifying commenter receives 1/30th and the unused portion remains in the pool reserve.
            When all 30 slots are filled, any sub-cent rounding dust (&lt; 30 micro-USDC) is
            allocated to rank #1.
          </li>
          <li>
            <strong>Ranking &amp; Deterministic Tie-Breakers.</strong> Contributors are ranked by
            net positive comment score within the epoch, with deterministic tie-breaking by comment
            count (descending) and wallet/user identifier (ascending).
          </li>
          <li>
            <strong>Anti-Manipulation &amp; Disqualification.</strong> Bots, automated scripts,
            sybil or multiple accounts controlled by one person, self-voting rings, vote-buying,
            spam, plagiarism, and coordinated brigading are strictly prohibited. Unstoppable Code
            LLC reserves the sole right to audit rankings, hide or flag abusive content, withhold
            accrued rewards, and disqualify any account suspected of manipulation or Terms
            violations prior to settlement.
          </li>
          <li>
            <strong>Claim Thresholds &amp; Settlement Rails.</strong> Earnings dripped into an
            on-chain Solana Multi-Splitter PDA vault are withdrawn directly by the user on-chain via{" "}
            <code>withdraw_usdc</code> (user pays standard network fees). Earnings tracked in
            platform-managed reserves accrue across days and pools and require a minimum claim of{" "}
            <strong>$1.00 USDC on Solana</strong> or <strong>$10.00 USDC on Ethereum</strong> to
            prevent dust gas waste. If a single chain’s reserve temporarily lacks liquid USDC during
            a claim, your accrued balance remains intact until you claim on the alternate supported
            chain or reserves are rebalanced.
          </li>
          <li>
            <strong>On-Chain Parameters &amp; Timelocks.</strong> On our Solana{" "}
            <code>usdc-prize-splitter</code> smart contract, the pool owner may decrease{" "}
            <code>daily_bps</code> immediately, while any increase to <code>daily_bps</code> (up to
            the on-chain maximum) is subject to a <strong>48-hour on-chain timelock</strong>.
            Protocol configuration governance also retains a{" "}
            <strong>72-hour timelocked emergency pool-owner recovery</strong> mechanism to prevent
            permanent loss of pool administration if an operator key is lost.
          </li>
        </ul>

        <h2 id="fees">4. Pool Funding, Domain Mints &amp; Protocol Fees</h2>
        <ul>
          <li>
            <strong>Not Charitable or Tax-Deductible Donations.</strong> Unstoppable Code LLC is a{" "}
            <strong>for-profit Wyoming LLC</strong>. Although parts of the interface may refer to
            funding a pool as “donating,”{" "}
            <strong>
              contributions to Prize Pools and domain mints are NOT charitable contributions and are
              NOT tax-deductible
            </strong>
            .
          </li>
          <li>
            <strong>96.5% / 3.5% Split.</strong> For custom USDC domain opening mints (minimum
            $0.01 USDC), <strong>96.5%</strong> seeds the domain’s Prize Pool reserve and{" "}
            <strong>3.5% (350 bps)</strong> is retained by Unstoppable Code LLC as a protocol
            revenue fee routed to a separate protocol revenue wallet.
          </li>
          <li>
            <strong>Final &amp; Non-Refundable.</strong> All on-chain USDC transfers, pool
            contributions, domain mints, and tips are final, irreversible, and non-refundable.
          </li>
        </ul>

        <h2 id="nfts">5. Digital Collectibles (NFTs), No Investment Advice &amp; No Deposit Insurance</h2>
        <ul>
          <li>
            <strong>Utility &amp; Collectible Only.</strong> Any NFTs, passes, or digital
            collectibles issued or supported by Unstoppable Code LLC are strictly digital
            collectibles or software access utilities—<strong>not</strong> securities, equity, debt,
            revenue-sharing instruments, or investment contracts. No fungible protocol token is
            offered or promised.
          </li>
          <li>
            <strong>No Guaranteed Earnings.</strong> Any illustrative reward figures or pool
            examples displayed in marketing materials or UI previews are examples only and do not
            guarantee any level of earnings.
          </li>
          <li>
            <strong>Not a Bank or Deposit Account.</strong> Accrued Prize Pool balances, reserves,
            and smart contract vaults are <strong>not</strong> bank accounts, checking accounts, or
            stored-value deposits, are <strong>not FDIC- or SIPC-insured</strong>, and earn no
            interest.
          </li>
        </ul>

        <h2 id="taxes">6. Taxes &amp; Identity Verification</h2>
        <p>
          You are solely responsible for determining, reporting, and paying all federal, state,
          local, and international taxes arising from USDC rewards, tips, or digital asset
          transactions (generally treated as ordinary income at fair market value upon receipt).
        </p>
        <p>
          Unstoppable Code LLC reserves the right to pause or condition any claim or payout on your
          completion of identity verification, sanctions screening, and delivery of valid tax
          documentation—including <strong>IRS Form W-9</strong> (for U.S. persons, for Form
          1099-MISC reporting at or above applicable IRS thresholds, such as $2,000 per calendar
          year starting in tax year 2026) or <strong>IRS Form W-8BEN / W-8BEN-E</strong> (for
          non-U.S. persons, subject to any legally required tax withholding).
        </p>

        <h2 id="dmca">7. User Content, On-Chain Permanence &amp; DMCA Policy</h2>
        <ul>
          <li>
            <strong>Your Content &amp; License.</strong> You retain ownership of original comments
            and content you submit, and you grant Unstoppable Code LLC a worldwide, non-exclusive,
            royalty-free, sublicensable license to host, display, distribute, index, hash, and
            cryptographically anchor your submissions as part of the Services.
          </li>
          <li>
            <strong>Prohibited Content &amp; Copyright Warranty.</strong> You represent that you own
            or have all necessary rights to post your comments, links, and memes. You may not post
            infringing copies of third-party copyrighted articles or media, illegal content,
            malware, harassment, doxxing, or fraudulent links.
          </li>
          <li>
            <strong>On-Chain &amp; IPFS Immutability.</strong> Comments, signed protocol actions,
            and daily Top-30 tally receipts may be batched into cryptographic Merkle roots and
            anchored permanently to <strong>IPFS</strong> and public blockchains such as{" "}
            <strong>Solana</strong>. Even if we hide or remove a comment from our website or API,{" "}
            <strong>
              public blockchain hashes, wallet addresses, and IPFS-pinned records cannot be altered
              or deleted
            </strong>
            . Do not post private or sensitive personal data.
          </li>
          <li>
            <strong>DMCA Copyright Takedown Notice.</strong> We respect intellectual property rights
            and comply with the Digital Millennium Copyright Act (17 U.S.C. § 512). To submit a
            takedown notice, email our DMCA Designated Agent at{" "}
            <a href="mailto:hello@unstoppablecode.com?subject=DMCA%20Takedown%20Notice%20-%20Comment%20Protocol">
              hello@unstoppablecode.com
            </a>{" "}
            with: (1) identification of the copyrighted work; (2) the exact URL or comment ID of the
            allegedly infringing material; (3) your contact information; (4) a good-faith statement
            that the use is unauthorized; (5) a statement under penalty of perjury that the notice
            is accurate and you are authorized to act; and (6) your physical or electronic
            signature. We may terminate repeat infringers.
          </li>
        </ul>

        <h2>8. Disclaimers &amp; Limitation of Liability</h2>
        <p>
          THE SERVICES, SMART CONTRACTS, PRIZE POOLS, AND APIS ARE PROVIDED “<strong>AS IS</strong>”
          AND “<strong>AS AVAILABLE</strong>” WITHOUT WARRANTIES OF ANY KIND, EXPRESS OR IMPLIED. WE
          DO NOT WARRANT UNINTERRUPTED OPERATION, BUG-FREE SMART CONTRACTS, BLOCKCHAIN OR RPC
          UPTIME, OR THE CONTINUED VALUE OR PEG OF USDC OR ANY DIGITAL ASSET.
        </p>
        <p>
          TO THE MAXIMUM EXTENT PERMITTED BY LAW, UNSTOPPABLE CODE LLC AND ITS MEMBERS, OFFICERS,
          AND CONTRIBUTORS SHALL NOT BE LIABLE FOR ANY INDIRECT, INCIDENTAL, SPECIAL, CONSEQUENTIAL,
          OR PUNITIVE DAMAGES, OR LOSS OF PROFITS, DATA, OR DIGITAL ASSETS. OUR AGGREGATE LIABILITY
          ARISING OUT OF OR RELATING TO THE SERVICES SHALL NOT EXCEED THE GREATER OF{" "}
          <strong>$100 USD</strong> OR THE PROTOCOL FEES YOU ACTUALLY PAID TO UNSTOPPABLE CODE LLC
          IN THE 12 MONTHS PRECEDING THE CLAIM.
        </p>

        <h2>9. Indemnification</h2>
        <p>
          You agree to indemnify and hold harmless Unstoppable Code LLC and its affiliates,
          officers, and contractors from any claims, damages, liabilities, and reasonable legal fees
          arising from your content, your violation of these Terms, your violation of applicable law
          or third-party rights, or your tax obligations.
        </p>

        <h2>10. Governing Law, Disputes &amp; Changes</h2>
        <p>
          These Terms are governed by the laws of the <strong>State of Wyoming</strong>, without
          regard to conflict-of-law principles. Any dispute not resolved informally within 30 days
          after written notice to{" "}
          <a href="mailto:hello@unstoppablecode.com">hello@unstoppablecode.com</a> shall be brought
          exclusively in the state or federal courts located in Wyoming, and you consent to personal
          jurisdiction and venue there.
        </p>
        <p>
          We may update these Terms at any time by revising the “Last updated” date above. Continued
          use of the Services after changes take effect constitutes acceptance of the updated Terms.
        </p>

        <h2>11. Contact</h2>
        <p>
          <strong>Unstoppable Code LLC</strong> (Wyoming Limited Liability Company)
          <br />
          Email: <a href="mailto:hello@unstoppablecode.com">hello@unstoppablecode.com</a>
          <br />
          Studio: <a href="https://unstoppablecode.com" rel="noopener noreferrer">https://unstoppablecode.com</a>
        </p>

        <footer className="privacy-page__footer">
          <p style={{ margin: 0 }}>
            <Link href="/">← Home</Link>
            {" · "}
            <Link href="/pools">Prize Pools</Link>
            {" · "}
            <Link href="/privacy">Privacy Policy</Link>
            {" · "}
            <Link href="/download">Extension download</Link>
          </p>
        </footer>
      </article>
    </div>
  );
}
