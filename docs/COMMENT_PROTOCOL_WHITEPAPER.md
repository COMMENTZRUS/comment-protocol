# Comment Protocol

## A Plain-English Guide to Portable Comments, Permanent Arweave Storage, Verifiable Votes, and Daily USDC Rewards

**Version:** 3.0 (Plain-English Edition — 3-Phase Decentralization)  
**Permanent Storage & Receipts:** Arweave (ArDrive Turbo) + IPFS + Solana SPL Memo v2  
**Browser Light Client:** Chrome / Brave / Edge / Opera / Firefox (Desktop + Android) Extension `v0.7.1`  
**Zero-Knowledge Settlement:** RISC Zero (Dual-Chain Solana `alt_bn128` + Ethereum Groth16)  
**Live App:** [www.commentprotocol.com](https://www.commentprotocol.com)

---

## 1. The Short Version (What Problem Are We Solving?)

Today, comments on the internet are broken in three ways:

1. **Platforms own your voice.** If you write a great comment on a news site, video platform, or social network, it is trapped inside that company's private database. If they shut down, ban you, or change their rules, your history and reputation disappear.
2. **Every website is a closed island.** You can't leave a comment on a webpage that turned comments off, and your reputation resets to zero every time you visit a new site.
3. **Great contributors earn nothing.** Helpful commenters create enormous value — explaining complex news, calling out scams, sharing real expertise — while platforms keep 100% of the ad revenue.

**Comment Protocol fixes all three:**
- It adds an **open comment layer on top of any webpage, domain, or app** (via our Chrome/Brave/Edge/Opera/Firefox browser extension, 1-line embeddable site widget, and partner apps like TopNews, Streamy, and RateMyVideo).
- Every comment and vote is **digitally signed**, assigned a tamper-proof **fingerprint ID**, permanently archived on **Arweave** (plus IPFS), and stamped onto **Solana** — so nobody (not even us) can silently rewrite history, forge your posts, or trap your data.
- Anyone can fund a **USDC Prize Pool** on **any webpage, domain, or board**, and **1% of that pool pays out every single day to the Top 30 commenters**.

---

## 2. How It Works (Without the Crypto Jargon)

Think of Comment Protocol like a **fast, normal web app** backed by a **permanent public library (Arweave)**, a **public notary clock (Solana)**, and a **pocket lie detector built right into your browser extension**.

Why not put every comment and upvote directly inside a blockchain smart contract? Because blockchains are slow and expensive for everyday social actions — paying a transaction fee just to click "upvote" would make the product unusable.

Instead, we combine the **instant speed of a modern web app** with **cryptographic guarantees anyone can check**:

### Step 1: 1-Click Signing & Fingerprint IDs (Zero Wallet Popups)
- When you sign in (with email or a Solana/Ethereum wallet), your browser or extension automatically creates a **session key** linked to your account.
- Whenever you post a comment, click upvote, or delete your own post, your browser **digitally signs** that action behind the scenes — zero annoying wallet popups.
- **Content-Addressed IDs:** Every new comment's ID is literally the **digital fingerprint (SHA-256 hash)** of its signed text and metadata. Nobody can quietly swap out what you wrote under the same ID without breaking the fingerprint.

### Step 2: 10-Minute Permanent Archives (Arweave + IPFS + Solana)
Every 10 minutes, our committer bundles all new signed comments and signed actions (votes, author deletes, and moderation labels):
1. **Archives the full signed comments permanently to Arweave** (via ArDrive Turbo) alongside IPFS. Unlike regular cloud servers — or even IPFS pins that vanish if someone stops paying a monthly bill — **Arweave is pay-once, store-forever permanent storage**.
2. **Stamps one tiny digital fingerprint (a Merkle root) + the Arweave & IPFS links onto Solana** using the SPL Memo program (costing less than a tenth of a cent per batch, whether the batch has 1 comment or 10,000!).

> **The True Exit Guarantee:** Even if `commentprotocol.com` and every Pinata IPFS pin vanished tomorrow, **nothing is lost**. Anyone can run our zero-dependency, open-source **Community Indexer** (`indexer/` — one command, no database required) using only **Solana + Arweave** to rebuild every comment thread, verify every signature, and serve the entire network independently.

### Step 3: Your Browser Extension Is a Verifying Light Client (`v0.7.1`)
Most web apps ask you to blindly trust whatever the server sends to your screen. Our `v0.7.1` browser extension (available on Desktop Chrome/Brave/Edge/Opera/Firefox plus Firefox for Android and extension-capable Android Chromium browsers) **checks the math locally on your own device**:
- **Local Signature & Proof Verification:** Every time you open a thread, the extension verifies each comment's Ed25519 signature, checks that the comment actually belongs to the exact webpage you're viewing (preventing cross-page spoofing), and checks its Merkle inclusion proof right in your browser — showing a real **`✓ Verified Locally`** badge (or a red **`⚠ Unverified`** warning if a server ever tries to tamper with a comment).
- **Switch Indexers Anytime:** Open the **⚙ Settings** icon in the side panel and point the extension at **any Community Indexer URL** (even one running on your own laptop). Your private login token is strictly isolated and **never** sent to third-party indexers.
- **Censorship Watchdog:** The extension remembers the signed comments you recently posted. If an indexer ever quietly drops one of your posts, the Watchdog alerts you and gives you a **1-click Escape Hatch**.

### Step 4: Censorship Escape Hatch ("Force-Include on Solana")
What if our server went offline or someone tried to censor your comment or vote?
- You can broadcast a tiny **~200-byte receipt directly to Solana** (costing ~\$0.0005) using our **Force-Include** escape hatch (`POST /api/v1/force-include/prepare` or directly from the extension).
- Every Community Indexer, our own automated Solana scanner, and the daily ZK tally engine **must** read and include verified Force-Include posts and votes straight from Solana L1 — making censorship economically and technically pointless.

---

## 3. How Rewards Work: Daily 1% USDC Prize Pools

Anyone — a reader, a community, a brand, or a website owner — can attach a **permanent, permissionless USDC Prize Pool** to:
1. **A specific webpage** (e.g., a breaking news article, research paper, or product page), **or**
2. **An entire domain** (e.g., `coindesk.com`), **or**
3. **Any partner app board or discussion topic** (like TopNews boards, markets, maps, podcasts, memes, transactions, or stars).

### The 1% Daily Multi-Splitter Rule
- Every day at **08:00 UTC** (3:00 AM EST / Midnight PST), **1% of each funded prize pool** is distributed across the **Top 30 highest-scoring commenters** for that day.
- Each ranked slot earns **1/30th of the daily 1% budget** via our constant-time on-chain Multi-Splitter (`usdc-prize-splitter` on Solana / `MultiSplitter` on Ethereum).
- If fewer than 30 people commented that day (say, only 5 people), those 5 people still receive their exact 1/30th shares — and the remaining 25/30ths stay safely inside the pool reserve to reward future days.
- **Perpetual & Permanent:** Because only 1% drips out per day, a funded prize pool never empties overnight — and once funded on-chain, funds are locked in smart-contract vaults dedicated solely to commenter rewards.
- **Protocol fee:** A flat **3.5% protocol fee** sustains hosting, anchoring, and verification infrastructure. The other **96.5%** goes straight into commenter prize pools.

### Your 3-Bucket USDC Wallet (Unified Across Apps)
Every user account has three clear USDC buckets (shared seamlessly across Comment Protocol, the browser extension, and partner L2 apps like TopNews):

| Bucket | What It Is For |
|---|---|
| **Comment Earnings** | Your daily Top-30 prize pool payouts (and tips you route here). Withdraw straight to your Solana or Ethereum wallet anytime. |
| **Reputation** | Optional USDC balance staked to signal skin-in-the-game credibility and unlock higher trust tiers. |
| **Tip Jar** | A pre-funded USDC balance for **instant, zero-gas 1-click tips** (`$0.50`, `$1`, `$5`, or custom) to great commenters anywhere on the web. |

You control where incoming tips land — route them to **Comment Earnings**, **Reputation**, or straight back into your **Tip Jar**.

---

## 4. Preventing Cheating: Auditable Today, Mathematically Uncheatable with RISC Zero

How do you know the Top 30 daily winners weren't picked unfairly?

We use a **3-layer trustless verification stack** where every layer builds on the exact same signed data:

### Layer 1 — Live Today: Permanent Daily Tally Receipts (Arweave + IPFS + Solana)
Every time the daily 1% distribution runs, Comment Protocol permanently archives a **Daily Tally Receipt** to **Arweave + IPFS** and anchors its fingerprint on **Solana**:
- Every signed vote is deduplicated (`1 vote per voter per comment`), self-votes are ignored, author-deleted comments are excluded, and Solana Force-Include votes are folded in deterministically.
- **Anyone can re-run the tally independently** using our open-source verifier (`scripts/verify-from-solana.mjs`) or Community Indexer without trusting our database.

### Layer 2 — Self-Hosted RISC Zero Proving (Optional Railway Worker)
Our open-source Rust tally circuit (`contracts/zk-tally`) runs inside **RISC Zero's zkVM** (deployable as a self-hosted CPU worker on Railway at ~\$10–\$20/mo with zero GPU needed for STARK proofs, or upgradeable to **Boundless** GPU proving for Groth16 proofs at scale):
- It mathematically checks every single Ed25519 comment signature, vote signature, author delete, Force-Include memo, and deduplication rule inside the proof.
- It outputs **one compact cryptographic receipt** + a fixed 1,989-byte dual-chain journal listing the exact Top-30 winners and their Solana + Ethereum payout addresses, permanently archived on Arweave.

### Layer 3 — Trustless On-Chain Groth16 Settlement (Devnet-Ready)
Our upgraded Solana **`usdc-prize-splitter`** (using Solana's native `alt_bn128` BN254 pairing syscalls) and Ethereum **`RiscZeroTallyVerifier.sol`** can verify that **one daily Groth16 proof directly on-chain**:
- **Chunked Proof Staging:** A temporary `ProofBuffer` PDA stages the 1,989-byte journal cleanly under Solana's 1,232-byte transaction limit and refunds rent upon verification.
- **Permissionless Settlement:** Anyone (not just Comment Protocol) can submit a valid proof (`submit_risc0_epoch_proof`), clear prior-day shares (`clear_previous_epoch_shares_chunk`), apply the new Top-30 winners (`apply_proven_shares_chunk`), and trigger the daily drip (`drip_daily_zk`).
- **Irreversible ZK Lock (`set_zk_enforced`):** Once battle-tested on Devnet and activated per pool, admin share overrides are **permanently disabled** — even if our web servers were hacked, an attacker could never forge winners or divert prize pool USDC.

---

## 5. Honest Architecture Snapshot (What's Live Today vs. Devnet-Ready)

We believe in being 100% transparent about what is live in production today versus what is staged for Devnet verification before touching live mainnet vaults:

| Component | Status Today | Plain-English Meaning |
|---|---|---|
| **Signed comments, votes & deletes** | **Live (Mainnet)** | Every post, vote, and delete is Ed25519-signed with 1-click UX and content-addressed IDs. |
| **Permanent Arweave + IPFS + Solana DA** | **Live (Mainnet)** | Every 10 minutes, full signed comment batches, action bundles, and daily receipts are permanently archived on Arweave (ArDrive Turbo) + IPFS and stamped on Solana. |
| **Solana Force-Include Escape Hatch** | **Live (Mainnet)** | Users can bypass any censoring server by stamping a ~200B Memo directly onto Solana L1. |
| **Browser Extension Light Client (`v0.7.1`)** | **Live (Packaged)** | Verifies signatures & Merkle proofs locally in your browser (desktop + Android), watches for censorship, and connects to custom Community Indexers. |
| **Standalone Community Indexer (`indexer/`)** | **Live (Open Source)** | 1-command zero-Postgres node that syncs the entire protocol purely from Solana + Arweave + IPFS. |
| **Daily 1% USDC Multi-Splitter Pools** | **Live (Mainnet)** | Active USDC prize pool vaults on Solana (`DtrDjzhj...`) & Ethereum, unified with partner L2s like TopNews. |
| **On-Chain Groth16 ZK Lock (`set_zk_enforced`)** | **Built & Unit-Tested (Devnet-First)** | Full BN254 Groth16 verifier & permissionless settlement built and audited (22/22 Rust tests passing); intentionally staged for Devnet verification before upgrading live mainnet vaults. |

---

## 6. Ways to Use Comment Protocol

1. **Browser Extension (`v0.7.1` — Chrome, Brave, Edge, Opera, Firefox, Firefox for Android & Android Chromium):** Press `Alt+C` on desktop (or tap the extension icon on Android) on any webpage to read locally verified comments, quick-vote (`u`), tip USDC (`t`), add a Prize Pool, or point **⚙ Settings** at your own Community Indexer.
2. **Website Directory ([commentprotocol.com](https://www.commentprotocol.com)):** Explore active domains, live prize pools, Hall of Fame earners, FAQs, and claim your domain as a DNS-verified **Domain Sponsor** (`/sponsors`).
3. **Embeddable Comments & Open APIs (`/developers`):** Drop one `<script src="https://www.commentprotocol.com/embed.js">` tag onto any website, call our CORS-enabled REST & Force-Include APIs, or spin up your own **Community Indexer** in 30 seconds.
4. **Partner L2 Ecosystem:** Partner apps like **TopNews** (`topnews.network`), **Streamy**, and **RateMyVideo** sit directly on top of Comment Protocol's unified comment, identity, and USDC prize pool layer.
