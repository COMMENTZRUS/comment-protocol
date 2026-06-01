# Comment Protocol — Product Roadmap

**Version:** 1.0  
**Date:** June 2026  
**Source:** [ROADNAP COMMENT.pdf](file:///C:/Users/pm/Downloads/ROADNAP%20COMMENT.pdf) (internal strategy)  
**Related:** [CURRENT_STATE_WHITEPAPER.md](./CURRENT_STATE_WHITEPAPER.md) · [PRODUCT_STRATEGY.md](./PRODUCT_STRATEGY.md)

---

## Positioning

> **Comment Protocol is the open reputation and discussion layer for AI-era media.**

Not “comments on Solana.” The market problem is bigger: AI slop, bot comments, fake engagement, low-trust news, fragmented social graphs, creator monetization, and moderation fatigue.

**Market message:**

> Comment Protocol makes internet comments trustworthy, portable, and monetizable.

Comments must become:

1. Verifiably human
2. Portable across apps
3. Monetizable
4. Moderatable without central censorship *(latent — see §Moderation policy)*
5. Useful to AI agents and search engines
6. Cheap enough for mass-market usage

---

## Global constraint: moderation stays latent

**Content moderation is intentionally deferred.** We build trust, reputation, and verification infrastructure first. **No moderation UI** ships until the team explicitly enables it via `MODERATION_UI_ENABLED=true` (default: off). This applies through Phase 3 and beyond — backend/schema/API only until then.

| Category | Phase 1–3 (default) | When `MODERATION_UI_ENABLED=true` |
|----------|---------------------|-----------------------------------|
| Humanity tiers, reputation APIs | ✅ Backend + trust UX | — |
| Target intelligence / trust API | ✅ API only | — |
| Solana/IPFS proof badge | Minimal trust UI | — |
| Community Notes | **LATENT** — schema/API only | Optional trust UI |
| Moderation lenses, pools, appeals | **LATENT** — API/filter hooks only | First moderation UI |
| Publisher moderation console | **LATENT** — analytics only | Full console |
| Report/dispute flows in TopNews | **LATENT** — admin hooks exist | User-facing flows |

Existing admin hooks (`ProtocolReport`, `ProtocolModerationAction`, admin API) remain. **`GET /api/v1/moderation/recommendation/:targetHash`** returns scores for integrators — no product UI.

---

## Killer feature set (top 10)

| # | Feature | Phase | UI | Status |
|---|---------|-------|-----|--------|
| 1 | Verified-human comments | 1 | Latent API | ✅ Backend + TopNews filter |
| 2 | Portable reputation passport | 2–3 | Profile later | ✅ API + `/passport/[wallet]` |
| 3 | Community Notes for every URL | 2–3 | **LATENT** | 🟡 Schema + vote API |
| 4 | Solana/IPFS proof badge | 1 | Minimal badge | ✅ TopNews badge |
| 5 | Reputation-weighted sorting | 2 | Feed sort | ✅ API + TopNews |
| 6 | Comment tipping and rewards | 2–3 | Tipping UI | ✅ TopNews tip button |
| 7 | Staked claims with slashing | 3–4 | Stake UI | 🟡 Reputation stake API (latent) |
| 8 | Publisher embeddable widget | 2 | Embed | ✅ embed.js |
| 9 | Browser extension | 3 | Extension | ✅ v0.3.0 |
| 10 | Trust/sentiment API | 1 | API only | ✅ Live |

**Legend:** ✅ Done · 🟡 In progress · ⬜ Not started

---

## Feature catalog (all 16 pillars)

Each pillar maps to a phase. Items marked **LATENT** have backend/schema work only — no product UI.

---

### 1. Proof-of-humanity / anti-bot reputation

**Phase:** 1 (backend) → 2 (filter UX)

| Tier | Meaning |
|------|---------|
| 0 | Anonymous wallet / unlinked |
| 1 | Email/social verified (Privy) |
| 2 | Wallet aged + activity verified |
| 3 | Proof-of-human (World ID, etc.) |
| 4 | Staked / reputation-backed identity |

**UX principle:** Optional — “Show me verified-human comments first.” Not forced on everyone.

| Deliverable | Phase | UI | Status |
|-------------|-------|-----|--------|
| `User.humanityTier` in Postgres | 1 | — | 🟡 |
| Tier 1 on Privy login | 1 | — | 🟡 |
| `GET /api/v1/reputation/:wallet` | 1 | — | 🟡 |
| World ID / PoH integration | 2 | — | 🟡 API + optional proof verify |
| Verified-human feed filter | 2 | Trust filter | ✅ TopNews |

---

### 2. Cross-app portable reputation

**Phase:** 2 (API) → 3 (passport UX)

Every user gets a **Comment Reputation Passport**:

```text
patrick.sol
Comment Reputation: 842
Verified Human: Yes
Top Categories: Crypto, AI, Film
Useful Replies: 192
Community Notes Accepted: 17
Reports Upheld: 0
Apps Used: TopNews, future apps
```

| Reputation type | Purpose |
|-----------------|---------|
| Global | General trust across protocol |
| Category | Trust in crypto, AI, politics, film, sports |
| App-local | Community-specific score |
| Negative | Spam, abuse, brigading *(latent)* |

| Deliverable | Phase | UI | Status |
|-------------|-------|-----|--------|
| `protocolReputationScore` + `categoryReputation` | 1 | — | 🟡 |
| Reputation bump on comment create | 1 | — | 🟡 |
| Reputation API | 1 | — | 🟡 |
| Passport profile page | 3 | Profile | ✅ `/passport/[wallet]` |
| Cross-app reputation in feed | 3 | Badge | ✅ Passport link in TopNews |

---

### 3. Community Notes–style fact checking *(LATENT)*

**Phase:** 2 backend → 3 optional trust UI (not moderation chrome)

Relevant for TopNews. Bridge between comments and credibility.

```ts
CommunityNote {
  targetCommentId
  claimHash
  noteBody
  sources[]
  author
  reputationWeight
  status: pending | helpful | disputed | rejected
}
```

**Market message (future):** “Community Notes for every website.”

| Deliverable | Phase | UI | Status |
|-------------|-------|-----|--------|
| `CommunityNote` schema + indexer | 2 | **LATENT** | ✅ |
| Notes API (create, vote, status) | 2 | **LATENT** | 🟡 Vote + admin PATCH |
| Notes in target intelligence API | 2 | — | ✅ |
| Notes UI in TopNews / widget | 3 | Trust UI | **LATENT** — off |

---

### 4. AI-readable comment summaries and sentiment

**Phase:** 1 (aggregates) → 2 (LLM summaries) → 3 (API monetization)

Comment Protocol becomes the **credibility API for public URLs**.

```http
GET /api/v1/target/:targetHash/intelligence?appId=topnews
```

```json
{
  "trustScore": 82,
  "humanVerifiedComments": 391,
  "botRisk": "low",
  "reputationWeightedScore": 71,
  "controversyScore": 88,
  "sentiment": "mixed",
  "summary": "...",
  "topArgumentsFor": [],
  "topArgumentsAgainst": [],
  "topCommunityNote": null
}
```

| Deliverable | Phase | UI | Status |
|-------------|-------|-----|--------|
| Target intelligence API (counts, scores) | 1 | — | 🟡 |
| LLM-generated summaries | 2 | — | 🟡 Optional OPENAI_API_KEY |
| `GET /api/v1/trust/url?url=...` | 3 | — | ✅ |
| `GET /api/v1/trust/token?mint=...` | 3 | — | ✅ |

---

### 5. Embeddable comments everywhere

**Phase:** 2 (widget) → 3 (distribution surfaces)

```html
<script src="https://commentprotocol.com/embed.js"
  data-target="canonical-url"
  data-app-id="myapp">
</script>
```

| Surface | Feature | Phase | Status |
|---------|---------|-------|--------|
| Website widget | Portable comments under any article | 2 | ✅ |
| WordPress plugin | Publisher adoption | 2 | ⬜ |
| Browser extension | Comments on any URL | 3 | ✅ v0.3.0 |
| Farcaster mini-app | Crypto-native distribution | 3 | ⬜ |
| Solana Blink | Comment, vote, tip from a link | 3 | ⬜ |
| Telegram bot | Thread for shared links | 3 | ⬜ |
| Discord bot | Reputation-gated discussions | 3 | ⬜ |
| Shopify / product pages | Reviews and discussion | 3 | ⬜ |

---

### 6. Comment tipping and creator rewards

**Phase:** 2 (SOL/USDC tips) → 4 (`$COMMENT` rewards)

**Message:** “Humans who create useful public knowledge should get paid.”

| Feature | Phase | Status |
|---------|-------|--------|
| Tip a comment (SOL, USDC) | 2 | ✅ |
| Reward useful replies (reputable upvotes) | 2 | 🟡 Vote weighting in sort |
| Creator rev share | 2 | 🟡 Tip fee split to treasury |
| App fee split (splitter model) | 2 | 🟡 tipFeeBps + treasuryWallet |
| Bounty threads | 3 | ⬜ |
| Pay-to-pin | 3 | ⬜ |
| Sponsored discussion | 3 | ⬜ |
| `$COMMENT` rewards | 4 | ⬜ |

---

### 7. Stake-weighted posting and slashing

**Phase:** 3 (reputation stake) → 4 (token stake)

Optional lanes — do **not** require staking for every comment.

| Lane | UX | Phase |
|------|-----|-------|
| Free comment | Normal signed comment | Live |
| Verified comment | Requires human verification | 2 |
| Staked comment | User stakes tokens behind claim | 4 |
| Expert comment | Requires category reputation | 3 |
| Publisher comment | Signed by app/publisher identity | 3 |

**Primitive:** Proof-backed speech. Slashing for spam, fraud, bot-generated content *(appeals latent until Phase 3)*.

| Deliverable | Phase | Status |
|-------------|-------|--------|
| Staking lanes (on-chain) | 4 | ⬜ |
| Slashing + appeals backend | 3 | **LATENT** | 🟡 Stake slash + appeals API |
| Staked-claim badge in feed | 3 | ⬜ | **LATENT** — API only |

---

### 8. Multi-leaf Merkle batching

**Phase:** 1 — **priority upgrade**

Every ~5 minutes:

1. Collect all pending comments
2. Build Merkle tree
3. Commit one root on-chain
4. Expose proof per comment

```http
GET /api/v1/comment/:commentId/proof
```

```json
{
  "cid": "...",
  "batchId": "...",
  "merkleRoot": "...",
  "merkleProof": [],
  "solanaTx": "...",
  "verified": true
}
```

**Trust badge (minimal UI, not moderation):**

```text
Verified on Solana · IPFS archived · Signed by patrick.sol · Batch #1042
```

| Deliverable | Phase | Status |
|-------------|-------|--------|
| Multi-leaf committer (group by app) | 1 | 🟡 |
| `ProtocolBatch` model + manifest on IPFS | 1 | 🟡 |
| Proof endpoint with Merkle data | 1 | 🟡 |
| Verified badge in TopNews | 1 | ✅ |
| Cron every 5 min | 1 | 🟡 (Vercel cron exists) |

---

### 9. Verified Discussion UI

**Phase:** 2 (trust filters) — moderation-adjacent items **LATENT**

**Filters (Phase 2 — trust only, not moderation lenses):**

| Filter | Phase | Moderation? |
|--------|-------|-------------|
| All | Live | — |
| Verified Humans | 2 | No |
| High Reputation | 2 | No |
| Newest | Live | — |
| Controversial | 2 | No |
| Staked Claims | 3 | No |
| Community Notes | 3 | **LATENT** |
| People I Follow | 3 | No |
| Experts | 3 | No |

**Badges (Phase 1–2):**

| Badge | Phase |
|-------|-------|
| ✓ Human verified | 2 |
| ✓ IPFS stored | 1 |
| ✓ Solana committed | 1 |
| ✓ High reputation | 2 |
| ✓ Staked claim | 3 |
| ✓ Community note accepted | 3 **LATENT** |
| ✓ App moderator | **LATENT** — admin only |

**Default sort (Phase 2):**

```text
reputation weight + verified-human signal + freshness + abuse penalty + app preference
```

Not raw upvote count.

---

### 10. Decentralized moderation markets *(LATENT — Phase 3 only)*

**No UI in Phase 1–2.** Document and schema only where needed.

Protocol objects (future):

```ts
Report          // exists (ProtocolReport)
ModerationVote
Appeal
ModeratorPool
AppPolicy
```

| Policy | Description |
|--------|-------------|
| Free speech mode | Only illegal/spam hidden |
| Publisher mode | App moderates aggressively |
| Community mode | Reputation holders moderate |
| DAO mode | Token/stake-weighted moderation |
| Custom mode | App-defined rules |

**Moderation lenses (Phase 3 — first moderation UI):**

```text
Default Lens · No-Spam Lens · Crypto Twitter Lens · Free Speech Lens
Family Friendly Lens · Verified Humans Only Lens
```

Inspired by Bluesky/AT Protocol user agency model.

---

### 11. Comments for AI agents

**Phase:** 3–4

| Feature | Phase | Status |
|---------|-------|--------|
| Agent comment type + disclosure metadata | 3 | 🟡 Ingest wired |
| Agent DID/wallet/IPFS identity | 3 | 🟡 agentDid field |
| Human-vs-agent label | 3 | 🟡 API field (no UI) |
| Separate agent reputation | 3 | 🟡 agentReputationScore |
| App permission scopes (allow/block agents) | 3 | 🟡 allowAgents in policy |

---

### 12. Canonical targets beyond URLs

**Phase:** 2 (token, wallet) → 3 (full set)

```ts
target.type:
  | "url" | "domain" | "article" | "token" | "wallet" | "nft"
  | "video" | "podcast" | "github_repo" | "x_post" | "farcaster_cast"
  | "bluesky_post" | "product" | "contract" | "proposal" | "dao_vote"
```

| Vertical | Why | Phase |
|----------|-----|-------|
| News articles | TopNews exists | Live |
| Crypto tokens | Scam warnings, reputation | 2 |
| Wallet addresses | Trust warnings | 2 |
| Smart contracts | Audit notes | 3 |
| DAO proposals | Governance discussion | 3 |
| GitHub repos | Dev reputation | 3 |
| Products / videos | Decentralized reviews | 3 |

**Message:** Every token page has portable, human-verified comments and scam warnings.

---

### 13. Publisher tools

**Phase:** 2 (analytics + widget) → 3 (full console)

**Publisher Console (Phase 2 — no moderation panel):**

- Install widget
- View top commenters
- Export discussion analytics
- Enable tipping
- Set fee split
- Trust/sentiment analytics

**Phase 3 additions (moderation latent until then):**

- Set moderation policy **LATENT**
- Assign moderators **LATENT**
- Create gated threads

**Go-to-market:** “Replace Disqus with Comment Protocol.”

---

### 14. Reputation-gated communities

**Phase:** 3 — revenue product

| Community type | Gate |
|----------------|------|
| Crypto alpha thread | Verified human + stake |
| Founder comments | Paid pass |
| Token-holder discussion | NFT/token gate |
| Expert Q&A | Reputation threshold |
| News debate | No new accounts / anti-bot |
| DAO governance | Token + reputation |

---

### 15. Data products / API monetization

**Phase:** 3+

| API | Buyer | Status |
|-----|-------|--------|
| URL trust score | Browsers, search, AI | ✅ trust/url |
| Human sentiment API | Media companies | 🟡 intelligence API |
| Crypto scam warning API | Wallets, explorers | 🟡 trust/token |
| Reputation API | Apps, communities | 🟡 |
| Comment intelligence API | AI/search tools | 🟡 |
| Moderation recommendation API | Publishers | **LATENT** |

Example endpoints:

```http
GET /api/v1/trust/url?url=https://...
GET /api/v1/trust/token?mint=...
GET /api/v1/reputation/:wallet
GET /api/v1/moderation/recommendation/:targetHash   # LATENT
```

---

### 16. Interoperability (Farcaster, Lens, Bluesky, ActivityPub)

**Phase:** 3

Become the comment/reputation layer underneath many networks — not a full social network.

| Network | Integration | Phase |
|---------|-------------|-------|
| Farcaster | Cast → protocol threads | 3 |
| Lens | Profile mapping | 3 |
| Bluesky/ATProto | Mirror / annotate | 3 |
| ActivityPub/Mastodon | Federated bridge | 4 |
| X/Twitter | Browser extension overlay | 3 |
| Reddit | Thread import / reputation mirror | 4 |

---

## Phased execution plan

### Phase 1 — Credible, scalable MVP *(now — Q2 2026)*

Turn the hybrid attestation MVP into a visibly verifiable product.

| # | Item | UI | Status |
|---|------|-----|--------|
| 1 | v2 multi-config on mainnet | — | ✅ |
| 2 | Multi-leaf Merkle batching | — | 🟡 Code shipped — prod migrate + verify |
| 3 | Public proof endpoint | — | ✅ |
| 4 | Humanity tier + reputation fields | — | ✅ |
| 5 | Target intelligence API | — | ✅ |
| 6 | Privy Solana wallet login | Yes | ✅ |
| 7 | Dedicated RPC provider | — | 🟡 Env documented — set Helius on Vercel |
| 8 | `create_user_profile` in production flow | — | 🟡 Prepare/confirm API + TopNews best-effort |
| 9 | E2E QA: login → comment → batch → proof | — | 🟡 `scripts/e2e-proof.mjs` |
| 10 | Minimal “Verified on Solana / IPFS” badge | Trust | 🟡 TopNews item threads |

**Phase 1 exit criteria:** Comment → IPFS → Merkle batch → Solana tx → proof API returns valid Merkle proof.

---

### Phase 2 — Useful to users *(Q3 2026)*

Product people can understand. Trust UX yes; moderation UI no.

| # | Item | Moderation? | Status |
|---|------|-------------|--------|
| 1 | Reputation-weighted sorting | No | 🟡 API + TopNews item threads |
| 2 | Verified-human comments filter | No | 🟡 API + TopNews item threads |
| 3 | Comment tipping (SOL/USDC) | No | 🟡 API + TopNews tip button |
| 4 | Community Notes backend | **LATENT** | 🟡 Schema + API |
| 5 | Top commenter profiles | No | ✅ `/api/v1/apps/:appId/top-commenters` |
| 6 | App-level moderation policies | **LATENT** — config only | 🟡 GET `/api/v1/apps/:appId/policy` |
| 7 | Publisher dashboard (analytics) | No mod panel | ✅ API + `/publisher` page |
| 8 | Embeddable widget | No | ✅ `embed.js` + `/embed/protocol` |
| 9 | Token + wallet target types | No | 🟡 Server types expanded |
| 10 | World ID / PoH tier 3 | No | 🟡 POST `/api/v1/humanity/worldid/confirm` |

---

### Phase 3 — Defensible protocol *(Q4 2026)*

Protocol infrastructure. **Moderation UI stays off by default** — enable with `MODERATION_UI_ENABLED=true`.

| # | Item | UI? | Status |
|---|------|-----|--------|
| 1 | Cross-app reputation passport | Trust page | 🟡 API + `/passport/[wallet]` |
| 2 | Category-specific reputation in feed | Trust badge | 🟡 API fields live |
| 3 | Staked claims (reputation-backed) | — | 🟡 POST `/comment/:id/stake` |
| 4 | Slashing and appeals | **LATENT** | 🟡 Slash lib + appeals API |
| 5 | Moderator pools + moderation lenses | **LATENT** | 🟡 Schema + recommendation API |
| 6 | Community Notes trust UI | **LATENT** | 🟡 API only |
| 7 | Token-gated threads | **LATENT** | 🟡 Gate check API |
| 8 | API monetization (trust, scam warnings) | — | 🟡 trust/url, trust/token live |
| 9 | Farcaster / Bluesky / Lens bridges | — | 🟡 Import stubs |
| 10 | Browser extension | Trust UX | ✅ v0.3.0 |
| 11 | Reputation-gated communities | **LATENT** | 🟡 Thread gate schema |
| 12 | AI agent comment type | — | 🟡 Schema field |

---

### Phase 4 — Launch `$COMMENT` carefully *(2027)*

**Do not launch the token before behavior loops work.** See [PHASE4_TOKEN.md](./PHASE4_TOKEN.md).

| Use | Description |
|-----|-------------|
| Staking | Back high-trust comments |
| Slashing | Penalize spam/fraud |
| Rewards | Pay useful commenters/moderators |
| App budgets | Apps subsidize comments |
| Governance | Policy and treasury decisions |
| Fee routing | Protocol/app/creator splits |
| Boosts | Paid visibility, reputation constrained |

Bad token design attracts farmers. Good design rewards **verified useful participation**, not raw activity.

---

## API reference (roadmap)

| Endpoint | Phase | Status |
|----------|-------|--------|
| `POST /api/v1/comments` | Live | ✅ |
| `GET /api/v1/thread/:targetHash` | Live | ✅ |
| `GET /api/v1/comment/:id/proof` | 1 | 🟡 |
| `GET /api/v1/reputation/:wallet` | 1 | 🟡 |
| `GET /api/v1/target/:targetHash/intelligence` | 1 | 🟡 |
| `GET /api/v1/trust/url` | 3 | ✅ |
| `GET /api/v1/trust/token` | 3 | ✅ |
| `GET /api/v1/moderation/recommendation/:targetHash` | 3 | **LATENT** — API only |
| `GET /api/v1/threads/gate` | 3 | 🟡 |
| `POST /api/v1/appeals` | 3 | **LATENT** |
| `POST /api/v1/bridges/farcaster` | 3 | 🟡 stub |
| `GET /api/v1/passport/:wallet` | 3 | → `/passport/:wallet` page |

---

## Repos

| Repo | Role |
|------|------|
| `commentzrus-ecosystem-contracts` | On-chain program + SDK |
| `comment-protocol` | Indexer, APIs, latent trust layer |
| `TopNews` | First integrator |
| `TopNews-API` | Legacy HN-style data |

---

## Document history

| Version | Date | Change |
|---------|------|--------|
| 1.0 | June 2026 | Full roadmap from ROADNAP COMMENT.pdf; moderation latent through Phase 2 |

*COMMENTZRUS — internal roadmap. Moderation UI intentionally deferred to Phase 3.*
