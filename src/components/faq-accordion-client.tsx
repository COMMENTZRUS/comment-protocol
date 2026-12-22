"use client";

import { useState } from "react";
import Image from "next/image";

type FaqSectionId = "journey" | "clocks" | "treasure-map" | "verify" | "zk-rollup";

const ALL_IDS: FaqSectionId[] = [
  "journey",
  "clocks",
  "treasure-map",
  "verify",
  "zk-rollup",
];

export function FaqAccordionClient() {
  // Every section starts collapsed showing ONLY the question bar.
  const [openIds, setOpenIds] = useState<Set<FaqSectionId>>(() => new Set());

  const toggle = (id: FaqSectionId) => {
    setOpenIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  const allOpen = openIds.size === ALL_IDS.length;

  return (
    <div className="faq-wrap">
      <div className="faq-toolbar">
        <div>
          <h2 className="faq-toolbar-title">Frequently Asked Questions</h2>
          <p className="faq-toolbar-sub">
            Click any question below to open the illustrated plain-English guide.
          </p>
        </div>
        <div className="faq-toolbar-actions">
          <button
            type="button"
            className={
              allOpen
                ? "faq-toggle-all-btn faq-toggle-all-btn--ghost"
                : "faq-toggle-all-btn"
            }
            onClick={() => setOpenIds(allOpen ? new Set() : new Set(ALL_IDS))}
          >
            {allOpen ? "Collapse all" : "Expand all"}
          </button>
        </div>
      </div>

      {/* Q1 — Episode 1: The 4-Step Galaxy Trip */}
      <section className="faq-item">
        <button
          type="button"
          className={
            openIds.has("journey")
              ? "faq-trigger faq-trigger--open"
              : "faq-trigger"
          }
          aria-expanded={openIds.has("journey")}
          aria-controls="faq-panel-journey"
          onClick={() => toggle("journey")}
        >
          <span className="faq-trigger-q">
            Where do my comments go when I click Post?
          </span>
          <span className="faq-trigger-chevron" aria-hidden="true">
            ▾
          </span>
        </button>

        {openIds.has("journey") ? (
          <div id="faq-panel-journey" className="faq-panel-body">
            <div className="faq-speech-bubble">
              <strong>
                The Big Idea (Think &ldquo;ZK Rollup Post Office + Cosmic Notary&rdquo;):
              </strong>{" "}
              Writing every word directly onto a blockchain would feel slow and cost
              a fortune. Instead, your browser stamps your comment with an unforgeable
              signature in 1 click, our speedy app shows it immediately,{" "}
              <strong>Arweave</strong> saves the permanent public batch forever, every{" "}
              <strong>10 minutes</strong> a Merkle fingerprint seals onto{" "}
              <strong>Solana</strong>, and every day our{" "}
              <strong>RISC Zero ZK Prover</strong> proves the vote tally mathematically!
            </div>

            <div className="faq-comic-panel">
              <div className="faq-comic-panel-top">
                <span>EPISODE 1: THE 4-STEP GALAXY TRIP OF YOUR COMMENT</span>
                <span>From 1 Click → Permanent Arweave + Solana ZK Proof</span>
              </div>
              <div className="faq-comic-art-wrap">
                <Image
                  src="/images/faq/episode-1-journey.jpg"
                  alt="4-Step Galaxy Trip of Your Comment: Your Device, Speed Cloud, Permanent Storage Island, Solana Planet"
                  width={1376}
                  height={768}
                  className="faq-comic-img"
                  priority
                />
              </div>
              <div className="faq-strip-4">
                <div className="faq-step-cell">
                  <div className="faq-step-badge faq-sb-gold">1 · YOUR DEVICE</div>
                  <div className="faq-step-title">Signed in 1 Click!</div>
                  <div className="faq-step-desc">
                    Your browser silently stamps every comment and upvote with a
                    delegated Ed25519 session key. Zero wallet popups, zero gas fees!
                  </div>
                </div>
                <div className="faq-step-cell">
                  <div className="faq-step-badge faq-sb-blue">2 · SPEED CLOUD</div>
                  <div className="faq-step-title">Shows Instantly!</div>
                  <div className="faq-step-desc">
                    Our fast indexer checks your signature, gives your comment a
                    content-addressed ID, and shows it live in milliseconds across
                    Comment Protocol &amp; Top News.
                  </div>
                </div>
                <div className="faq-step-cell">
                  <div className="faq-step-badge faq-sb-green">
                    3 · ARWEAVE + IPFS
                  </div>
                  <div className="faq-step-title">Saved Permanently!</div>
                  <div className="faq-step-desc">
                    Every signed comment and vote batch is archived permanently on{" "}
                    <strong>Arweave</strong> (with IPFS CIDs) so nobody ever has to
                    pay monthly hosting to keep history alive.
                  </div>
                </div>
                <div className="faq-step-cell">
                  <div className="faq-step-badge faq-sb-purple">
                    4 · SOLANA + ZK PROOF
                  </div>
                  <div className="faq-step-title">Notary &amp; ZK Sealed!</div>
                  <div className="faq-step-desc">
                    Every <strong>10 minutes</strong>, a Merkle root stamps onto{" "}
                    <strong>Solana</strong> (~$0.0007), and every day{" "}
                    <strong>RISC Zero</strong> seals a cryptographic proof of the Top
                    30 winners!
                  </div>
                </div>
              </div>
            </div>

            <div className="faq-cards-3">
              <div className="faq-story-card faq-story-card--blue">
                <h3>⚡ Why Keep a Fast Indexer?</h3>
                <p>
                  So pages load in a blink, sorting by <strong>Top</strong> or{" "}
                  <strong>Newest</strong> feels instant, and nobody ever waits 15
                  seconds for a blockchain spinner.
                </p>
                <p>
                  <strong>Remember:</strong> It&apos;s just the fast display shelf —
                  never the source of truth!
                </p>
              </div>
              <div className="faq-story-card faq-story-card--green">
                <h3>📦 Why Permanent Arweave + IPFS?</h3>
                <p>
                  <strong>Arweave</strong> stores full signed comment &amp; vote
                  batches permanently with zero recurring pinning fees, while every
                  comment&apos;s ID is hashed straight from its exact text.
                </p>
                <p>
                  <strong>Zero lock-in:</strong> Anyone can rebuild the entire
                  network from Arweave + Solana anytime.
                </p>
              </div>
              <div className="faq-story-card faq-story-card--purple">
                <h3>⛓️ Why Solana + RISC Zero?</h3>
                <p>
                  Solana is our unstoppable <strong>public clock, Force-Include
                  escape hatch &amp; USDC Prize Pool Vault</strong> — while{" "}
                  <strong>RISC Zero</strong> proves off-chain vote counts without
                  paying gas per vote!
                </p>
              </div>
            </div>
          </div>
        ) : null}
      </section>

      {/* Q2 — Episode 2: The 3 Cosmic Clocks */}
      <section className="faq-item">
        <button
          type="button"
          className={
            openIds.has("clocks")
              ? "faq-trigger faq-trigger--open"
              : "faq-trigger"
          }
          aria-expanded={openIds.has("clocks")}
          aria-controls="faq-panel-clocks"
          onClick={() => toggle("clocks")}
        >
          <span className="faq-trigger-q">
            How often does it hit the blockchain — and how do daily prize pools work?
          </span>
          <span className="faq-trigger-chevron" aria-hidden="true">
            ▾
          </span>
        </button>

        {openIds.has("clocks") ? (
          <div id="faq-panel-clocks" className="faq-panel-body">
            <div className="faq-comic-panel">
              <div className="faq-comic-panel-top">
                <span>
                  EPISODE 2: THREE SMOOTH SCHEDULES — ZERO WAITING FOR USERS!
                </span>
                <span>Instant UX · 10-Min Anchors · Daily USDC Payouts</span>
              </div>
              <div className="faq-comic-art-wrap">
                <Image
                  src="/images/faq/episode-2-clocks.jpg"
                  alt="The 3 Cosmic Clocks: Instant 0 sec, Every 10 Minutes Solana Batch Rocket, Every 24 Hours Daily 1% Prize Pool Drip"
                  width={1376}
                  height={768}
                  className="faq-comic-img"
                />
              </div>
              <div className="faq-strip-3">
                <div className="faq-step-cell">
                  <div className="faq-step-badge faq-sb-gold">
                    ⚡ INSTANT (0 SEC)
                  </div>
                  <div className="faq-step-title">Post, Upvote &amp; Reply</div>
                  <div className="faq-step-desc">
                    Click once and your comment or upvote is signed locally with a
                    session key, appears live right away, gets a permanent hash ID,
                    and hops into the next 10-minute rollup batch!
                  </div>
                </div>
                <div className="faq-step-cell">
                  <div className="faq-step-badge faq-sb-green">
                    🚀 EVERY 10 MINUTES
                  </div>
                  <div className="faq-step-title">
                    Arweave + Solana Batch Rocket
                  </div>
                  <div className="faq-step-desc">
                    144 times a day, new comments, signed upvotes, deletes &amp; any
                    Solana Force-Include memos are uploaded permanently to{" "}
                    <strong>Arweave</strong> and sealed with one Merkle root on{" "}
                    <strong>Solana</strong> (~$0.0007).
                  </div>
                </div>
                <div className="faq-step-cell">
                  <div className="faq-step-badge faq-sb-purple">
                    🏆 EVERY 24 HOURS
                  </div>
                  <div className="faq-step-title">
                    RISC Zero Proof + 1% USDC Drip!
                  </div>
                  <div className="faq-step-desc">
                    Once a day, our <strong>RISC Zero ZK Prover</strong> verifies the
                    daily vote tally into a cryptographic STARK proof, seals the
                    receipt on Arweave + Solana, and splits{" "}
                    <strong>1% of each USDC prize pool</strong> across the Top 30!
                  </div>
                </div>
              </div>
            </div>
          </div>
        ) : null}
      </section>

      {/* Q3 — Treasure Map & Trust Model */}
      <section className="faq-item">
        <button
          type="button"
          className={
            openIds.has("treasure-map")
              ? "faq-trigger faq-trigger--open"
              : "faq-trigger"
          }
          aria-expanded={openIds.has("treasure-map")}
          aria-controls="faq-panel-treasure-map"
          onClick={() => toggle("treasure-map")}
        >
          <span className="faq-trigger-q">
            Where does every piece of data live — and what can (or can&apos;t) be faked?
          </span>
          <span className="faq-trigger-chevron" aria-hidden="true">
            ▾
          </span>
        </button>

        {openIds.has("treasure-map") ? (
          <div id="faq-panel-treasure-map" className="faq-panel-body">
            <div className="faq-table-card">
              <div className="faq-table-head-bar">
                🗺️ Quick Treasure Map — Where Does Everything Actually Live?
              </div>
              <div className="faq-table-scroll">
                <table className="faq-table">
                  <thead>
                    <tr>
                      <th style={{ width: "22%" }}>Item</th>
                      <th style={{ width: "24%" }}>Fast Indexer (Postgres)</th>
                      <th style={{ width: "27%" }}>
                        Permanent DA (Arweave + IPFS)
                      </th>
                      <th style={{ width: "27%" }}>Solana + RISC Zero ZK</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr>
                      <td>
                        <strong>Your Comment + Signature</strong>
                      </td>
                      <td>Shows on the page immediately</td>
                      <td>
                        <span className="faq-ok">✓</span> Full signed comment
                        archived permanently on Arweave
                      </td>
                      <td>
                        <span className="faq-ok">✓</span> Merkle root &amp; Arweave
                        TX sealed every 10 minutes
                      </td>
                    </tr>
                    <tr>
                      <td>
                        <strong>Upvotes, Deletes &amp; Mod Labels</strong>
                      </td>
                      <td>Updates scores &amp; threads instantly</td>
                      <td>
                        <span className="faq-ok">✓</span> Bundled every 10 min into
                        a permanent Arweave Action Batch
                      </td>
                      <td>
                        <span className="faq-ok">✓</span> Batch root sealed on
                        Solana every 10 minutes
                      </td>
                    </tr>
                    <tr>
                      <td>
                        <strong>Force-Include Escape Hatch</strong>
                      </td>
                      <td>Auto-ingested by scanner cron</td>
                      <td>
                        <span className="faq-ok">✓</span> Included in the next
                        Arweave rollup batch
                      </td>
                      <td>
                        <span className="faq-ok">✓</span> Sent directly to Solana
                        L1 inbox — impossible to censor!
                      </td>
                    </tr>
                    <tr>
                      <td>
                        <strong>Daily Top 30 &amp; ZK Proof</strong>
                      </td>
                      <td>Shown on pool leaderboards</td>
                      <td>
                        <span className="faq-ok">✓</span> Full Daily Tally Receipt
                        + RISC Zero STARK proof archived
                      </td>
                      <td>
                        <span className="faq-ok">✓</span> Receipt sealed + 1% USDC
                        sent via Multisplitter
                      </td>
                    </tr>
                    <tr>
                      <td>
                        <strong>Prize Pool USDC Cash</strong>
                      </td>
                      <td>Read-only balance display</td>
                      <td>— (money stays safely on-chain)</td>
                      <td>
                        <span className="faq-ok">✓</span> Locked directly in the
                        Solana USDC Vault
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </div>

            <div className="faq-cards-2">
              <div className="faq-story-card faq-story-card--green">
                <h3>🛡️ What Nobody Can EVER Fake</h3>
                <p>
                  • <strong>Your voice:</strong> Nobody — not even Comment Protocol
                  — can post or vote as you without your cryptographic key.
                </p>
                <p>
                  • <strong>History:</strong> Once sealed on Arweave + Solana,
                  tweaking even a single letter breaks the Merkle proof immediately.
                </p>
                <p>
                  • <strong>Vote math:</strong> Our RISC Zero zkVM checks every
                  signature, blocks self-votes, and deduplicates votes into a
                  verifiable mathematical proof.
                </p>
                <p>
                  • <strong>Censorship resistance:</strong> If a relay ever drops
                  your post, 1-click <strong>Force-Include</strong> writes it
                  straight to Solana L1!
                </p>
              </div>
              <div className="faq-story-card faq-story-card--gold">
                <h3>🤝 Honest Everyday Controls</h3>
                <p>
                  • <strong>Keeping feeds clean:</strong> Website admins can filter
                  spam from the default feed view, while every moderation label stays
                  logged openly.
                </p>
                <p>
                  • <strong>Zero lock-in:</strong> Because every 10-minute batch
                  lives permanently on Arweave and anchors on Solana, anyone can run
                  our open-source Community Indexer to mirror the whole network!
                </p>
              </div>
            </div>
          </div>
        ) : null}
      </section>

      {/* Q4 — Episode 3: Merkle Shield vs. The Comment Gremlin */}
      <section className="faq-item">
        <button
          type="button"
          className={
            openIds.has("verify")
              ? "faq-trigger faq-trigger--open"
              : "faq-trigger"
          }
          aria-expanded={openIds.has("verify")}
          aria-controls="faq-panel-verify"
          onClick={() => toggle("verify")}
        >
          <span className="faq-trigger-q">
            How can anyone prove a comment is 100% real on the blockchain?
          </span>
          <span className="faq-trigger-chevron" aria-hidden="true">
            ▾
          </span>
        </button>

        {openIds.has("verify") ? (
          <div id="faq-panel-verify" className="faq-panel-body">
            <div className="faq-comic-panel">
              <div className="faq-comic-panel-top">
                <span>EPISODE 3: THE MERKLE SHIELD VS. THE COMMENT GREMLIN!</span>
                <span>Why Cheating &amp; Secret Edits Get Caught Immediately</span>
              </div>
              <div className="faq-comic-art-wrap">
                <Image
                  src="/images/faq/episode-3-verify.jpg"
                  alt="The Merkle Shield vs The Comment Gremlin: Valid comment verified on Solana vs tampered comment rejected"
                  width={1376}
                  height={768}
                  className="faq-comic-img"
                />
              </div>
              <div className="faq-strip-2">
                <div className="faq-step-cell">
                  <div className="faq-step-badge faq-sb-green">
                    ✓ LEFT SIDE · REAL COMMENT
                  </div>
                  <div className="faq-step-title">
                    Climbs the Crystal Tree Straight to Solana!
                  </div>
                  <div className="faq-step-desc">
                    Your comment&apos;s fingerprint climbs a tree of linked hashes (a{" "}
                    <strong>Merkle Tree</strong>) all the way up to the single master
                    seal stored on Solana. Everything matches 100% — green shield
                    approved!
                  </div>
                </div>
                <div className="faq-step-cell">
                  <div className="faq-step-badge faq-sb-red">
                    ✕ RIGHT SIDE · SNEAKY GREMLIN
                  </div>
                  <div className="faq-step-title">
                    Change 1 Letter → BOING! Instant Rejection!
                  </div>
                  <div className="faq-step-desc">
                    If anyone tries to erase or tweak even a single word (or stuff
                    fake votes), the author signature snaps and the fingerprint turns
                    into totally different gibberish — bounced straight off the
                    Solana shield!
                  </div>
                </div>
              </div>
            </div>

            <div className="faq-cards-2">
              <div className="faq-story-card faq-story-card--blue">
                <h3>🛰️ Way 1: Automatic Browser Light Node</h3>
                <p>
                  Install the <strong>Comment Protocol Browser Extension (v0.6.0)</strong>{" "}
                  and your browser becomes a real Light Node — automatically checking
                  every comment&apos;s Ed25519 signature, recomputing its Merkle
                  proof locally against Solana, and checking Arweave storage!
                </p>
                <p>
                  • Green shield = locally verified against Solana L1
                  <br />• Built-in <strong>Censorship Watchdog</strong> alerts you if
                  any post is ever dropped
                  <br />• 1-click <strong>Solscan</strong> &amp;{" "}
                  <strong>Arweave</strong> proof links on every comment
                </p>
              </div>
              <div className="faq-story-card faq-story-card--green">
                <h3>🚀 Way 2: Rebuild Everything Yourself (Zero Servers!)</h3>
                <p>
                  Even if Comment Protocol vanished tomorrow, anyone can sync the
                  entire protocol directly from Solana + Arweave using our free
                  open-source Community Indexer:
                </p>
                <div className="faq-code-strip">
                  $ npx tsx scripts/community-indexer.ts
                </div>
                <p>
                  It fetches every Solana anchor &amp; Force-Include memo, downloads
                  every Arweave batch, checks every signature, and verifies RISC Zero
                  tally proofs from scratch!
                </p>
              </div>
            </div>

            <div className="faq-speech-bubble faq-speech-bubble--purple">
              <strong>🌟 Live Right Now &amp; Phase 3 Roadmap:</strong>{" "}
              <strong>Live Today on Mainnet</strong>, every comment, upvote, delete,
              and daily Top 30 receipt is cryptographically signed, permanently
              archived on <strong>Arweave</strong>, anchored on{" "}
              <strong>Solana</strong> every 10 minutes, verified locally by the{" "}
              <strong>v0.6.0 Light Node extension</strong>, and proven by our live{" "}
              <strong>RISC Zero STARK Prover</strong> (verifiable anytime via{" "}
              <code>POST /api/v1/pools/verify-proof</code>).{" "}
              <strong>Next Up (Phase 3 On-Chain Enforcement)</strong>, our audited
              Solana <code>usdc-prize-splitter</code> with native{" "}
              <code>alt_bn128</code> Groth16 verification has passed full SBF testing
              and is queued for external audit sign-off before upgrading mainnet
              vaults!
            </div>
          </div>
        ) : null}
      </section>

      {/* Q5 — ZK Rollup & Light Node Plain-English Explainer */}
      <section className="faq-item">
        <button
          type="button"
          className={
            openIds.has("zk-rollup")
              ? "faq-trigger faq-trigger--open"
              : "faq-trigger"
          }
          aria-expanded={openIds.has("zk-rollup")}
          aria-controls="faq-panel-zk-rollup"
          onClick={() => toggle("zk-rollup")}
        >
          <span className="faq-trigger-q">
            How do RISC Zero ZK proofs, the Light Node extension, and Force-Include work?
          </span>
          <span className="faq-trigger-chevron" aria-hidden="true">
            ▾
          </span>
        </button>

        {openIds.has("zk-rollup") ? (
          <div id="faq-panel-zk-rollup" className="faq-panel-body">
            <div className="faq-speech-bubble">
              <strong>Think of Comment Protocol as a Sovereign Social Rollup:</strong>{" "}
              You get Web2 speed with <strong>1-click session keys</strong> (no
              wallet popups!), while <strong>Arweave</strong> holds the permanent
              data, <strong>Solana</strong> provides unstoppable ordering &amp; USDC
              vaults, <strong>RISC Zero</strong> proves the vote math, and your{" "}
              <strong>browser extension</strong> verifies it all independently!
            </div>

            <div className="faq-cards-3">
              <div className="faq-story-card faq-story-card--purple">
                <h3>🧮 RISC Zero ZK Proofs</h3>
                <p>
                  Instead of paying blockchain fees for every single upvote, our{" "}
                  <strong>RISC Zero zkVM</strong> replays the whole day&apos;s signed
                  comments and votes off-chain — checking every Ed25519 signature,
                  blocking self-votes, and deduplicating votes.
                </p>
                <p>
                  It produces one compact cryptographic <strong>STARK/Groth16
                  receipt</strong> that proves the Top 30 leaderboard is 100% honest!
                </p>
              </div>
              <div className="faq-story-card faq-story-card--blue">
                <h3>🛰️ Extension Light Node</h3>
                <p>
                  Every user running our Chrome/Firefox{" "}
                  <strong>v0.6.0 extension</strong> automatically acts as a light
                  verifier — recomputing Merkle proofs locally in the sidebar instead
                  of blindly trusting our website.
                </p>
                <p>
                  <strong>Zero setup:</strong> It runs quietly in the background and
                  works with 1-click session keys!
                </p>
              </div>
              <div className="faq-story-card faq-story-card--green">
                <h3>🚨 1-Click Force-Include</h3>
                <p>
                  Worried a server could ever shadow-ban or drop your comment? Click{" "}
                  <strong>Force-Include</strong> to send your signed comment or
                  vote straight to Solana L1&apos;s public inbox.
                </p>
                <p>
                  Every indexer and the RISC Zero prover must include it — making
                  censorship impossible!
                </p>
              </div>
            </div>
          </div>
        ) : null}
      </section>
    </div>
  );
}
