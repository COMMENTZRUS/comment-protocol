# Comment Protocol — Product Strategy

**One-liner:** The open reputation and discussion layer for AI-era media.

**Tagline:** Comment Protocol makes internet comments trustworthy, portable, and monetizable.

**Canonical roadmap:** [ROADMAP.md](./ROADMAP.md) — full feature catalog, phased plan, and status tracking.

**Production status:** [CURRENT_STATE_WHITEPAPER.md](./CURRENT_STATE_WHITEPAPER.md)

---

## Core constraint

**Content moderation stays latent through Phase 2.** We ship trust, reputation, verification, and proof infrastructure first. Community Notes, moderation lenses, moderator pools, appeals, and publisher moderation consoles are documented in the roadmap but **no new moderation UI** until Phase 3.

What ships now:

- Humanity tiers and reputation (API/backend)
- Multi-leaf Merkle batching + proof endpoint
- Target intelligence API (credibility layer for AI/search)
- Minimal Solana/IPFS trust badges (not moderation)

What stays latent:

- Community Notes UI
- Moderation lenses and markets
- User-facing report/dispute flows
- Publisher moderation console

---

## Killer features (10)

See [ROADMAP.md § Killer feature set](./ROADMAP.md#killer-feature-set-top-10) for full status table.

1. Verified-human comments
2. Portable reputation passport
3. Community Notes for every URL *(latent)*
4. Solana/IPFS proof badge
5. Reputation-weighted sorting
6. Comment tipping and rewards
7. Staked claims with slashing
8. Publisher embeddable widget
9. Browser extension
10. Trust/sentiment API

---

## Phases (summary)

| Phase | Goal | Moderation |
|-------|------|------------|
| **1** | Credible, scalable MVP | None — backend only |
| **2** | Useful to users (trust UX) | Latent — config/schema only |
| **3** | Defensible protocol | **First moderation UI** |
| **4** | `$COMMENT` token | Governance + slashing |

Full detail: [ROADMAP.md](./ROADMAP.md)

---

*COMMENTZRUS — June 2026*
