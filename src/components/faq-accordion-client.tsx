"use client";

import { useState } from "react";
import Image from "next/image";

type FaqSectionId = "journey" | "clocks" | "treasure-map" | "verify";

const ALL_IDS: FaqSectionId[] = ["journey", "clocks", "treasure-map", "verify"];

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
                The Big Idea (Think &ldquo;Magic Post Office + Cosmic Notary&rdquo;):
              </strong>{" "}
              Writing every single word directly onto a blockchain would feel slow
              and cost a fortune. Instead, your browser stamps your comment with an
              unforgeable signature, our speedy app shows it immediately,{" "}
              <strong>IPFS</strong> saves the permanent public file, and every{" "}
              <strong>10 minutes</strong> a tiny proof seal is stamped onto{" "}
              <strong>Solana</strong> forever!
            </div>

            <div className="faq-comic-panel">
              <div className="faq-comic-panel-top">
                <span>EPISODE 1: THE 4-STEP GALAXY TRIP OF YOUR COMMENT</span>
                <span>From 1 Click → Permanent Solana Proof</span>
              </div>
              <div className="faq-comic-art-wrap">
                <Image
                  src="/images/faq/episode-1-journey.jpg"
                  alt="4-Step Galaxy Trip of Your Comment: Your Device, Speed Cloud, IPFS Island, Solana Planet"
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
                    Your browser stamps your comment or upvote with your secret key
                    (Ed25519). Zero wallet popups, zero gas fees!
                  </div>
                </div>
                <div className="faq-step-cell">
                  <div className="faq-step-badge faq-sb-blue">2 · SPEED CLOUD</div>
                  <div className="faq-step-title">Shows Instantly!</div>
                  <div className="faq-step-desc">
                    Our fast database checks your stamp and puts your comment live
                    on the webpage in milliseconds — just like a regular app.
                  </div>
                </div>
                <div className="faq-step-cell">
                  <div className="faq-step-badge faq-sb-green">3 · IPFS ISLAND</div>
                  <div className="faq-step-title">Saved Forever!</div>
                  <div className="faq-step-desc">
                    Your signed comment gets a unique fingerprint ID (called a{" "}
                    <strong>CID</strong>) and lives openly on IPFS where anyone can
                    download it.
                  </div>
                </div>
                <div className="faq-step-cell">
                  <div className="faq-step-badge faq-sb-purple">
                    4 · SOLANA PLANET
                  </div>
                  <div className="faq-step-title">Notary Sealed!</div>
                  <div className="faq-step-desc">
                    Every <strong>10 minutes</strong>, all new comments &amp; votes
                    are rolled into one tiny fingerprint and stamped onto Solana
                    (~$0.0007)!
                  </div>
                </div>
              </div>
            </div>

            <div className="faq-cards-3">
              <div className="faq-story-card faq-story-card--blue">
                <h3>⚡ Why Keep a Fast Database?</h3>
                <p>
                  So pages load in a blink, sorting by <strong>Top</strong> or{" "}
                  <strong>Newest</strong> feels instant, and nobody ever waits 15
                  seconds for a blockchain spinner.
                </p>
                <p>
                  <strong>Remember:</strong> It&apos;s just the fast display shelf —
                  not the lockbox!
                </p>
              </div>
              <div className="faq-story-card faq-story-card--green">
                <h3>📦 Why Use IPFS?</h3>
                <p>
                  IPFS is a public file network where every file&apos;s address is
                  made from its exact text. Change even one comma and the address
                  changes completely!
                </p>
                <p>
                  <strong>No lock-in:</strong> Anyone can copy and keep the files.
                </p>
              </div>
              <div className="faq-story-card faq-story-card--purple">
                <h3>⛓️ Why Use Solana?</h3>
                <p>
                  Solana acts as the world&apos;s unstoppable{" "}
                  <strong>public clock &amp; notary</strong> — AND runs the live{" "}
                  <strong>USDC Prize Pool Vault</strong> that pays top commenters
                  every day!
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
                    Click once and your comment or upvote is signed locally, appears
                    live right away, gets its IPFS file ID, and hops into the next
                    10-minute rocket!
                  </div>
                </div>
                <div className="faq-step-cell">
                  <div className="faq-step-badge faq-sb-green">
                    🚀 EVERY 10 MINUTES
                  </div>
                  <div className="faq-step-title">The Solana Batch Rocket</div>
                  <div className="faq-step-desc">
                    144 times a day, our mail-captain bundles all new comments,
                    signed upvotes &amp; deletes into one tiny Merkle fingerprint
                    and stamps it on Solana (~$0.0007).
                  </div>
                </div>
                <div className="faq-step-cell">
                  <div className="faq-step-badge faq-sb-purple">
                    🏆 EVERY 24 HOURS
                  </div>
                  <div className="faq-step-title">Daily 1% Prize Pool Drip!</div>
                  <div className="faq-step-desc">
                    Once a day, Solana&apos;s smart-contract vault automatically
                    splits <strong>1% of each USDC prize pool</strong> across the
                    Top 30 commenters — and stamps a public receipt!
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
                      <th style={{ width: "24%" }}>Fast App (Postgres)</th>
                      <th style={{ width: "27%" }}>Public Files (IPFS)</th>
                      <th style={{ width: "27%" }}>Solana Blockchain</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr>
                      <td>
                        <strong>Your Comment + Signature</strong>
                      </td>
                      <td>Shows on the page immediately</td>
                      <td>
                        <span className="faq-ok">✓</span> Permanent signed file
                        (CID) listed in every batch
                      </td>
                      <td>
                        <span className="faq-ok">✓</span> Fingerprint &amp; IPFS
                        link sealed every 10 minutes
                      </td>
                    </tr>
                    <tr>
                      <td>
                        <strong>Upvotes, Deletes &amp; Mod Labels</strong>
                      </td>
                      <td>Updates scores &amp; threads instantly</td>
                      <td>
                        <span className="faq-ok">✓</span> Bundled every 10 min into
                        one public Action File
                      </td>
                      <td>
                        <span className="faq-ok">✓</span> Bundle fingerprint sealed
                        every 10 minutes
                      </td>
                    </tr>
                    <tr>
                      <td>
                        <strong>Daily Top 30 Winners</strong>
                      </td>
                      <td>Shown on pool leaderboards</td>
                      <td>
                        <span className="faq-ok">✓</span> Full Daily Tally Receipt
                        (winners, scores, proofs)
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
                  — can post or vote as you without your key.
                </p>
                <p>
                  • <strong>History:</strong> Once sealed on Solana, secretly
                  changing a word breaks the proof instantly.
                </p>
                <p>
                  • <strong>Your deletes:</strong> If you delete your own comment,
                  admins can never un-delete it back into view.
                </p>
              </div>
              <div className="faq-story-card faq-story-card--gold">
                <h3>🤝 Honest Everyday Controls</h3>
                <p>
                  • <strong>Keeping feeds clean:</strong> Admins can hide spam from
                  the website view, and every moderation label is logged openly.
                </p>
                <p>
                  • <strong>Zero lock-in:</strong> Because every batch links
                  straight to real IPFS files, anyone can mirror the entire
                  conversation history anytime.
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
                <h3>🔍 Way 1: 1-Click Check Inside the App</h3>
                <p>
                  Click <strong>&ldquo;Verified Signature ✓&rdquo;</strong> right
                  under any comment on the website or browser extension sidebar to
                  see:
                </p>
                <p>
                  • Its permanent <strong>IPFS CID</strong> (digital file
                  fingerprint)
                  <br />• A live <strong>Solscan.io</strong> link to the exact
                  Solana batch transaction
                  <br />• The author&apos;s public <strong>Passport</strong>
                </p>
              </div>
              <div className="faq-story-card faq-story-card--green">
                <h3>🚀 Way 2: Check Without Our Servers At All!</h3>
                <p>
                  Even if Comment Protocol vanished tomorrow, anyone can start from
                  a single Solana transaction ID and run our free open-source
                  checker:
                </p>
                <div className="faq-code-strip">
                  $ node scripts/verify-from-solana.mjs --tx &lt;SOLANA_TX&gt;
                </div>
                <p>
                  It downloads the IPFS files, verifies every signature, and
                  recounts the Top 30 prize winners from scratch!
                </p>
              </div>
            </div>

            <div className="faq-speech-bubble faq-speech-bubble--purple">
              <strong>🌟 Today &amp; What&apos;s Coming Next:</strong>{" "}
              <strong>Today (Live on Solana Mainnet)</strong>, every comment,
              upvote, delete, and daily Top 30 payout receipt is signed, saved on
              IPFS, and stamped on Solana every 10 minutes so anyone can audit the
              math for <strong>$0</strong>.{" "}
              <strong>Next Up (for big $500+ prize pools)</strong>, we&apos;ve
              already built optional <strong>RISC Zero ZK Proofs</strong> so the
              Solana vault itself checks the math before sending a single cent!
            </div>
          </div>
        ) : null}
      </section>
    </div>
  );
}
