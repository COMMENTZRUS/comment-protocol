# Comment Protocol

## A Plain-English Guide to Portable Comments, Verifiable Votes, and Daily USDC Rewards

**Version:** 2.0 (Plain-English Edition)  
**Chains:** Solana & Ethereum (USDC)  
**Permanent Storage & Receipts:** IPFS + Solana SPL Memo v2  
**Zero-Knowledge Roadmap:** RISC Zero (Dual-Chain Ethereum + Solana Verification)  
**Live App:** [www.commentprotocol.com](https://www.commentprotocol.com)

---

## 1. The Short Version (What Problem Are We Solving?)

Today, comments on the internet are broken in three ways:

1. **Platforms own your voice.** If you write a great comment on a news site, video platform, or social network, it is trapped inside that company's private database. If they shut down or change their rules, your history and reputation disappear.
2. **Every website is a closed island.** You can't leave a comment on a webpage that turned comments off, and your reputation resets to zero every time you visit a new site.
3. **Great contributors earn nothing.** Helpful commenters create enormous value — explaining complex news, calling out scams, sharing real expertise — while platforms keep 100% of the ad revenue.

**Comment Protocol fixes all three:**
- It adds an **open comment layer on top of any webpage, domain, or app** (via our Chrome/Brave/Firefox browser extension, embeddable site widget, and partner apps like TopNews, Streamy, and RateMyVideo).
- Every comment and vote gets a **cryptographic receipt** anchored to IPFS and Solana so no one — not even us — can secretly rewrite history or forge authorship.
- Anyone can fund a **USDC Prize Pool** on **any webpage or domain**, and **1% of that pool pays out every single day to the Top 30 commenters**.

---

## 2. How It Works (Without the Crypto Jargon)

Think of Comment Protocol like a **fast, normal web app** paired with a **public notary stamp** that runs every 10 minutes.

Why not put every comment and upvote directly inside a blockchain smart contract? Because blockchains are slow and expensive for everyday social actions — paying a transaction fee just to click "upvote" would make the product unusable.

Instead, we combine the **speed of a modern web app** with the **verifiability of cryptography**:

### Step 1: 1-Click Signing (Zero Wallet Popups)
- When you sign in (with email or a Solana/Ethereum wallet), your browser or extension automatically creates a **temporary session key** linked to your account.
- Whenever you post a comment, click upvote, or delete your own post, your browser **digitally signs** that action behind the scenes.
- **What it feels like:** Instant 1-click commenting and voting — zero annoying wallet popups.
- **What it proves:** Nobody (including Comment Protocol) can ever fake a comment or vote under your identity.

### Step 2: 10-Minute Public Receipts (IPFS + Solana)
Every 10 minutes, our committer bundles all new signed comments and signed actions (votes, author deletes, and moderation labels):
1. **Saves the files to IPFS** (an open, content-addressed file network where every file gets a unique fingerprint called a **CID**).
2. **Includes every comment's real IPFS CID** inside a batch manifest so anyone can fetch every single post directly from public IPFS gateways.
3. **Stamps one tiny digital fingerprint (a Merkle root) onto Solana** using the SPL Memo program (costing less than a tenth of a cent per batch, whether the batch has 1 action or 10,000!).

> **Why this matters (The "Exit Guarantee"):** Even if our servers disappeared tomorrow, anyone can run our open-source verifier (`scripts/verify-from-solana.mjs`) using only Solana and public IPFS — **without touching our database** — to download the anchored comments, verify every signature, and prove nothing was altered.

---

## 3. How Rewards Work: Daily 1% USDC Prize Pools

Anyone — a reader, a community, a brand, or a website owner — can attach a **USDC Prize Pool** to:
1. **A specific webpage** (e.g., a breaking news article, research paper, or product page), **or**
2. **An entire domain** (e.g., `example.com`), **or**
3. **Any discussion topic** (markets, maps, podcasts, memes, transactions, or stars).

### The 1% Daily Multi-Splitter Rule
- Every day at **08:00 UTC** (3:00 AM EST / Midnight PST), **1% of each funded prize pool** is distributed across the **Top 30 highest-scoring commenters** for that day.
- Each ranked slot earns **1/30th of the daily 1% budget** via our constant-time Multi-Splitter.
- If fewer than 30 people commented that day (say, only 5 people), those 5 people still receive their exact 1/30th shares — and the remaining 25/30ths stay safely inside the pool reserve to reward future days.
- **Perpetual design:** Because only 1% drips out per day, a funded prize pool never empties overnight — it creates a lasting, compounding incentive for high-quality discussion.
- **Protocol fee:** A flat **3.5% protocol fee** sustains hosting, IPFS pinning, and verification infrastructure. The other **96.5%** stays dedicated to commenter rewards.

### Your 3-Bucket USDC Wallet
Every user account has three clear, separated USDC buckets (accessible on the website and right inside the browser extension):

| Bucket | What It Is For |
|---|---|
| **Comment Earnings** | Your daily Top-30 prize pool payouts (and tips you choose to route here). Withdraw straight to your Solana or Ethereum wallet anytime. |
| **Reputation** | Optional USDC balance staked to signal skin-in-the-game credibility and unlock higher trust tiers. |
| **Tip Jar** | A pre-funded USDC balance for **instant, zero-gas 1-click tips** (`$0.50`, `$1`, `$5`, or custom) to great commenters anywhere on the web. |

You control where incoming tips land — route them to **Comment Earnings**, **Reputation**, or straight back into your **Tip Jar**.

---

## 4. Preventing Cheating: Auditable Today, Mathematically Uncheatable Next

How do you know the Top 30 daily winners weren't picked unfairly?

We roll out trustlessness in **two clean stages** that build on the exact same signed data:

### Stage 1 — Live Today: Open Daily Tally Receipts (Optimistic Verification)
Every time the daily 1% distribution runs, Comment Protocol pins a **Daily Tally Receipt** to IPFS and anchors its fingerprint on Solana alongside the day's comment and vote batches.
- Every signed vote is deduplicated (`1 vote per voter per comment`), self-votes are ignored, and author-deleted comments are excluded.
- **Anyone can independently re-run the tally** using our open-source verifier CLI and verify that the Top 30 winners match the signed votes 100%. If an operator ever tried to cheat, the math immediately catches them in public.

### Stage 2 — Next Upgrade: RISC Zero Dual-Chain ZK Proofs
Once prize pools grow to high TVL, we turn *"anyone can catch cheating"* into *"cheating is mathematically impossible"*:
- Once per day, a **RISC Zero zero-knowledge prover** (via Bonsai / Boundless) runs the exact same open-source Rust tally engine (`contracts/zk-tally`) over the day's signed IPFS batches.
- It outputs **one single compact Groth16 proof** + a fixed 1,989-byte binary receipt containing each winner's Solana and Ethereum payout addresses.
- **Dual-Chain Verification:** That **one daily proof** can be verified directly by **both Ethereum (`RiscZeroTallyVerifier.sol`) and Solana (`usdc-prize-splitter`) smart contracts**! Even if our web servers were completely compromised, an attacker could not forge Top-30 winners or redirect prize pool funds.

---

## 5. Honest Architecture Snapshot (What's Decentralized Today vs. Indexed)

We believe in being 100% transparent about what runs on-chain/IPFS today and what runs on conventional infrastructure for speed:

| Component | Where It Runs Today | Why & Roadmap |
|---|---|---|
| **Comment authorship & votes** | Cryptographically signed (Ed25519) by user / delegated session key | Guarantees nobody can forge posts or votes under your wallet. |
| **Comment & vote archive** | Pinned to IPFS with real CIDs; Merkle roots anchored on Solana every 10 min | Anyone can rebuild & verify the log without our DB; adding redundant multi-pinning next. |
| **Daily payout math** | Auditable Daily Tally Receipts on IPFS + Solana today | Upgrading to **RISC Zero** dual-chain ZK proofs (Ethereum + Solana) as pool TVL scales. |
| **Fast reading, search & feeds** | Indexed in Postgres (Neon) & served via Vercel | Keeps page loads instant (<100ms) across websites, embeds, and the browser extension. |
| **Moderation & spam filtering** | Signed moderation actions + permanent author-delete tombstones | Moving toward open **moderation lenses** so each app chooses which moderators to trust while underlying IPFS comments stay immutable. |
| **Login & embedded wallets** | Privy + standard Solana/Ethereum wallets | Lets non-crypto users sign in with email in 10 seconds while still owning real cryptographic keys. |

---

## 6. Ways to Use Comment Protocol

1. **Browser Extension (Chrome, Brave, Firefox):** Press `Alt+C` on any webpage to read comments, quick-vote (`u`), tip USDC (`t`), or add a Prize Pool to **This Page** or **This Domain**.
2. **Website Directory ([commentprotocol.com](https://www.commentprotocol.com)):** Explore active domains, prize pools, hall of fame earners, and claim your domain as a DNS-verified **Domain Sponsor** (`/sponsors`).
3. **Embeddable Comments (`/developers`):** Drop one `<script src="https://www.commentprotocol.com/embed.js">` tag onto any website or WordPress blog to add portable, USDC-incentivized comments in 60 seconds.
4. **Open Ecosystem:** Any L2 app (like TopNews, Streamy, or RateMyVideo) can plug into our open `/api/v1/*` protocol API so comments and reputation flow seamlessly across apps.

---

## Summary

Comment Protocol is built to feel as fast and effortless as the best web apps, while giving users **real ownership, verifiable receipts, and daily USDC rewards**:

- **Write anywhere** (any URL, domain, or partner app).
- **Verify everything** (Ed25519 signatures + IPFS CIDs + Solana Merkle roots + RISC Zero dual-chain proofs).
- **Earn real USDC** (1% daily from funded prize pools to the Top 30 commenters + instant 1-click Tip Jar).
