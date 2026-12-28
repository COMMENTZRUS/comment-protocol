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
                The Big Idea (Think &ldquo;Fast App + Permanent Cosmic Notary&rdquo;):
              </strong>{" "}
              Putting every word directly onto a blockchain would be slow and
              expensive. Instead, your browser stamps your comment in 1 click, our
              app shows it right away, <strong>Arweave</strong> saves a permanent
              public copy forever, and every <strong>10 minutes</strong> a tiny
              fingerprint is sealed onto <strong>Solana</strong>!
            </div>

            <div className="faq-comic-panel">
              <div className="faq-comic-panel-top">
                <span>EPISODE 1: THE 4-STEP GALAXY TRIP OF YOUR COMMENT</span>
                <span>1 Click → Permanent Proof</span>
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
                    Your browser quietly stamps your comment or upvote with a
                    session key. Zero wallet popups, zero gas fees!
                  </div>
                </div>
                <div className="faq-step-cell">
                  <div className="faq-step-badge faq-sb-blue">2 · SPEED CLOUD</div>
                  <div className="faq-step-title">Shows Instantly!</div>
                  <div className="faq-step-desc">
                    Our fast app checks your stamp and displays your comment in
                    milliseconds — just like any regular website.
                  </div>
                </div>
                <div className="faq-step-cell">
                  <div className="faq-step-badge faq-sb-green">3 · ARWEAVE</div>
                  <div className="faq-step-title">Saved Forever!</div>
                  <div className="faq-step-desc">
                    Every signed comment and vote batch is archived permanently on{" "}
                    <strong>Arweave</strong> so nobody can lose or delete the
                    public record.
                  </div>
                </div>
                <div className="faq-step-cell">
                  <div className="faq-step-badge faq-sb-purple">
                    4 · SOLANA PLANET
                  </div>
                  <div className="faq-step-title">Notary Sealed!</div>
                  <div className="faq-step-desc">
                    Every <strong>10 minutes</strong>, all new comments &amp; votes
                    roll into one tiny seal stamped on <strong>Solana</strong>{" "}
                    (~$0.0007).
                  </div>
                </div>
              </div>
            </div>

            <div className="faq-cards-3">
              <div className="faq-story-card faq-story-card--blue">
                <h3>⚡ Why Keep a Fast App?</h3>
                <p>
                  So threads load instantly and sorting feels snappy — nobody waits
                  for a blockchain spinner. It&apos;s just the fast display shelf,
                  never the lockbox.
                </p>
              </div>
              <div className="faq-story-card faq-story-card--green">
                <h3>📦 Why Use Arweave?</h3>
                <p>
                  Arweave is permanent public storage with no monthly hosting fees.
                  Anyone in the world can download the full history anytime — zero
                  lock-in.
                </p>
              </div>
              <div className="faq-story-card faq-story-card--purple">
                <h3>⛓️ Why Solana + ZK Proofs?</h3>
                <p>
                  Solana acts as the unstoppable public clock and holds the{" "}
                  <strong>USDC Prize Pool Vaults</strong>, while daily math proofs
                  verify the vote counts without charging gas per vote.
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
                <span>Instant UX · 10-Min Seals · Daily USDC Payouts</span>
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
                    Click once and your comment or upvote is stamped locally, shows
                    up right away, and hops onto the next 10-minute rocket!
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
                    144 times a day, new comments, upvotes, and deletes are saved
                    permanently to <strong>Arweave</strong> and sealed with one
                    fingerprint on <strong>Solana</strong>.
                  </div>
                </div>
                <div className="faq-step-cell">
                  <div className="faq-step-badge faq-sb-purple">
                    🏆 EVERY 24 HOURS
                  </div>
                  <div className="faq-step-title">
                    Math Proof + 1% USDC Drip!
                  </div>
                  <div className="faq-step-desc">
                    Once a day, a zero-knowledge proof double-checks the vote
                    count, seals the receipt, and splits{" "}
                    <strong>1% of each USDC prize pool</strong> across the Top 30
                    commenters!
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
            Where does everything live — and what can (or can&apos;t) be faked?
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
                      <th style={{ width: "24%" }}>Fast App</th>
                      <th style={{ width: "27%" }}>Permanent Backup (Arweave)</th>
                      <th style={{ width: "27%" }}>Solana Blockchain</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr>
                      <td>
                        <strong>Your Comments</strong>
                      </td>
                      <td>Shows on the page instantly</td>
                      <td>
                        <span className="faq-ok">✓</span> Full signed comment saved
                        permanently
                      </td>
                      <td>
                        <span className="faq-ok">✓</span> Batch fingerprint sealed
                        every 10 minutes
                      </td>
                    </tr>
                    <tr>
                      <td>
                        <strong>Upvotes &amp; Deletes</strong>
                      </td>
                      <td>Updates scores immediately</td>
                      <td>
                        <span className="faq-ok">✓</span> Saved in every 10-minute
                        public batch
                      </td>
                      <td>
                        <span className="faq-ok">✓</span> Sealed on Solana every 10
                        minutes
                      </td>
                    </tr>
                    <tr>
                      <td>
                        <strong>Daily Top 30 &amp; Math Proof</strong>
                      </td>
                      <td>Shown on pool leaderboards</td>
                      <td>
                        <span className="faq-ok">✓</span> Full winners receipt +
                        RISC Zero math proof
                      </td>
                      <td>
                        <span className="faq-ok">✓</span> Receipt sealed + 1% USDC
                        paid out
                      </td>
                    </tr>
                    <tr>
                      <td>
                        <strong>Prize Pool Cash (USDC)</strong>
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
                <h3>🛡️ What Nobody Can Ever Fake</h3>
                <p>
                  • <strong>Your voice:</strong> Nobody — not even us — can post or
                  vote as you without your key.
                </p>
                <p>
                  • <strong>History &amp; votes:</strong> Tweaking a word breaks
                  the Solana seal, and daily zero-knowledge proofs check every vote
                  count.
                </p>
                <p>
                  • <strong>Censorship:</strong> If a server ever drops your post,
                  you can send it straight to Solana with 1-click{" "}
                  <strong>Force-Include</strong>.
                </p>
              </div>
              <div className="faq-story-card faq-story-card--gold">
                <h3>🤝 Honest Everyday Controls</h3>
                <p>
                  • <strong>Spam filtering:</strong> Website views can hide obvious
                  spam while keeping every moderation action logged openly.
                </p>
                <p>
                  • <strong>Zero lock-in:</strong> Because all batches live
                  permanently on Arweave and anchor on Solana, anyone can mirror
                  the whole network anytime.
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
            How can anyone prove a comment is 100% real — and what does the Light Node do?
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
                    Matches the Solana Seal 100%!
                  </div>
                  <div className="faq-step-desc">
                    Your comment&apos;s fingerprint links straight up to the master
                    seal stamped on Solana. Everything matches — green shield
                    approved!
                  </div>
                </div>
                <div className="faq-step-cell">
                  <div className="faq-step-badge faq-sb-red">
                    ✕ RIGHT SIDE · SNEAKY GREMLIN
                  </div>
                  <div className="faq-step-title">
                    Change 1 Letter → Instant Rejection!
                  </div>
                  <div className="faq-step-desc">
                    If anyone tweaks a single word or tries to stuff fake votes,
                    the stamp breaks and the fingerprint turns into totally
                    different gibberish — bounced right off the shield!
                  </div>
                </div>
              </div>
            </div>

            <div className="faq-cards-2">
              <div className="faq-story-card faq-story-card--blue">
                <h3>🛰️ Automatic Browser Light Node</h3>
                <p>
                  Every install of our <strong>Chrome or Firefox extension</strong>{" "}
                  quietly doubles as a Light Node — checking comment signatures and
                  Solana proofs right inside your browser so you never have to
                  blindly trust our servers.
                </p>
                <p>
                  It also runs a built-in <strong>Censorship Watchdog</strong> and
                  lets you 1-click <strong>Force-Include</strong> directly onto
                  Solana if a post is ever missing.
                </p>
              </div>
              <div className="faq-story-card faq-story-card--green">
                <h3>🚀 Verify Without Our Servers At All</h3>
                <p>
                  Even if Comment Protocol vanished tomorrow, anyone can rebuild
                  every thread and recount the Top 30 prize winners directly from{" "}
                  <strong>Solana + Arweave</strong> with our free open-source
                  checker:
                </p>
                <div className="faq-code-strip">
                  $ cd indexer &amp;&amp; npm start
                </div>
                <p>
                  Or independently audit any daily Solana tally receipt from the
                  command line with{" "}
                  <code>node scripts/verify-from-solana.mjs</code>.
                </p>
              </div>
            </div>

            <div className="faq-speech-bubble faq-speech-bubble--purple">
              <strong>🌟 Live Right Now:</strong> Every comment and upvote is
              stamped in 1 click (zero wallet popups), saved permanently on{" "}
              <strong>Arweave</strong>, sealed on <strong>Solana</strong> every 10
              minutes, checked locally by the{" "}
              <strong>Light Node browser extension</strong>, and backed by live{" "}
              <strong>RISC Zero zero-knowledge math proofs</strong> for daily prize
              pools!
            </div>
          </div>
        ) : null}
      </section>
    </div>
  );
}
