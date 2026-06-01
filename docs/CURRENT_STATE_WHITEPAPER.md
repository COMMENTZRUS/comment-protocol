# Comment Protocol — Current State Whitepaper

**Document type:** Production status & architecture (as deployed)  
**Version:** 2.0  
**Date:** June 2026  
**Network:** Solana mainnet-beta  
**Primary integrator:** TopNews (`topnews.network`)

For the long-form protocol vision, token economics, and full roadmap, see [COMMENT_PROTOCOL_WHITEPAPER.md](./COMMENT_PROTOCOL_WHITEPAPER.md) and **[ROADMAP.md](./ROADMAP.md)**. This document describes **what exists today**, **how it works in production**, and **what remains to be built**.

---

## Executive Summary

Comment Protocol is a portable comment layer: users sign canonical comment objects with a Solana wallet, content is pinned to IPFS, and commitments are written to an Anchor program on Solana. An off-chain indexer (Comment Protocol API) stores threads, votes, and moderation state in Postgres and exposes REST APIs to integrators.

**As of June 2026, the protocol is live on mainnet** with a production deployment at [commentprotocol.com](https://www.commentprotocol.com), integrated into [topnews.network](https://topnews.network) as the first application (`app_id: topnews`).

The on-chain program recently migrated to **multi-config v2**: multiple isolated protocol instances can share one program address, each with its own admin, apps, user profiles, and reputation namespace. Production runs instance **`commentzrus-prod`**.

What works end-to-end today:

- Privy login (email, social, Solana wallet) on TopNews and Comment Protocol
- Signed comment creation with wallet message signatures
- IPFS pinning via Pinata (with DB fallback disabled in production)
- Postgres-backed threading, voting, and indexing
- Periodic on-chain **multi-leaf Merkle** batch commitment via Vercel cron (~5 min)
- Proof endpoint: `GET /api/v1/comment/:id/proof`
- Reputation passport: `GET /api/v1/reputation/:wallet` + `/passport/[wallet]`
- Comment tipping (SOL/USDC) with optional app fee split to treasury wallet
- Trust/sentiment APIs: `/api/v1/trust/url`, `/api/v1/trust/token`, target intelligence
- Embeddable widget (`embed.js`) and publisher analytics dashboard
- Browser extension v0.3.0 (trust badges, sort/filter)
- Latent moderation backend (recommendation API, thread gates, appeals — **no UI**)

What is **not** live yet:

- `$COMMENT` token, on-chain staking, slashing, or emissions (see [PHASE4_TOKEN.md](./PHASE4_TOKEN.md))
- Full on-chain `CommentRecord` / `UserProfile` creation from every user transaction
- Permissionless app registration (factory-gated config creation)
- Content moderation UI (Community Notes display, lenses, appeals — **latent** until `MODERATION_UI_ENABLED=true`)
- LLM intelligence summaries (optional when `OPENAI_API_KEY` set; heuristic default)

---

## 1. System Architecture (Deployed)

```text
┌─────────────────────────────────────────────────────────────────────────┐
│  Clients                                                                 │
│  • topnews.network (Vite/React, Privy)                                  │
│  • www.commentprotocol.com (Next.js, Privy)                             │
│  • Embeds / future integrators (protocol-sdk)                           │
└───────────────────────────────┬─────────────────────────────────────────┘
                                │ HTTPS + Bearer (Privy JWT)
                                ▼
┌─────────────────────────────────────────────────────────────────────────┐
│  Comment Protocol API (Vercel — project comment-protocol-x5is)          │
│  • POST /api/v1/comments — ingest signed comment                        │
│  • GET  /api/v1/thread/:targetHash — thread tree                        │
│  • POST /api/v1/comment/:id/vote — vote                                 │
│  • GET  /api/cron/committer — batch committer (auth required)           │
│  • Postgres (Neon) + optional Redis                                     │
└───────────────┬───────────────────────────────┬─────────────────────────┘
                │ Pinata                          │ Solana RPC
                ▼                                 ▼
┌───────────────────────────┐     ┌─────────────────────────────────────┐
│  IPFS (Pinata)            │     │  Solana mainnet                      │
│  Canonical comment JSON   │     │  Program: 6T9t151KH4VKSVhPkmDmPp8…  │
│  CIDv1                    │     │  Config:  commentzrus-prod           │
└───────────────────────────┘     │  App:     topnews                      │
                                  └─────────────────────────────────────┘

┌─────────────────────────────────────────────────────────────────────────┐
│  TopNews-API (Railway) — legacy HN-style data; links to Comment Protocol│
└─────────────────────────────────────────────────────────────────────────┘
```

### Design split (unchanged from vision)

| Layer | Role | Production status |
|-------|------|-------------------|
| **Attestation** | Signed JSON + IPFS CID + Solana commitment | **Live** — Pinata + `commit_batch` |
| **State** | Profiles, reputation, stakes, disputes on-chain | **Partial** — program accounts exist; most state is off-chain DB today |
| **Indexer** | Verify signatures, serve threads/APIs | **Live** — Comment Protocol API |

The production path intentionally favors **throughput and UX**: comments are indexed immediately in Postgres and committed on-chain asynchronously every five minutes.

---

## 2. On-Chain Program (v2 Multi-Config)

**Repository:** `COMMENTZRUS/commentzrus-ecosystem-contracts`  
**Program ID (mainnet & devnet):** `6T9t151KH4VKSVhPkmDmPp8vbqBe7Wyd8YEXnNkFZXGA`  
**Upgrade authority:** deployer `6ZcvTkx4n2VKr24ce2AnKpo55iXKNudRdyLYwkZEVDEh`

### 2.1 Protocol instances (configs)

v2 introduces **tenant roots**. Each config is a separate protocol universe on the same program:

| Seed | Purpose |
|------|---------|
| `[b"config", config_id]` | Protocol instance (admin, treasury, fees, pause flag) |
| `[b"app", config, app_id]` | Registered application |
| `[b"profile", config, owner]` | User reputation account (per config) |
| `[b"comment", config, app_id, target_hash, cid_hash, author]` | Direct comment record |
| `[b"batch", config, app_id, batch_id]` | Merkle batch commitment |

**Factory gate:** only `CONFIG_FACTORY` (`6Zcv…`) may call `initialize_config`. This prevents first-come-first-serve admin takeover and allows spinning up new instances without redeploying program bytecode.

### 2.2 Production PDAs (`commentzrus-prod`)

| Account | Address |
|---------|---------|
| Config | `BwfR8DaM7u6KbjdPKKpXbci2v8VKFcTXGx2jAeAuJCo3` |
| App `topnews` | `9Z3SG4uo7VXeDWwMoMa94vdRQx9cBiAujmVRLQA5jznA` |

Legacy v1 singleton config (`G39HrwqCSJGjYjWzxdPceyeMVAKnoFrdDaEDZTtxkYTZ`) is **orphaned** after the v2 cutover; no migration was performed (minimal on-chain user data existed).

### 2.3 Implemented instructions

| Instruction | Status | Notes |
|-------------|--------|-------|
| `initialize_config` | Live | Factory-gated; takes `config_id` slug |
| `register_app` | Live | Used at deploy for `topnews` |
| `create_user_profile` | In program | Not yet called from production clients |
| `post_comment_direct` | In program | Not yet called from production clients |
| `commit_batch` | **Live** | Used by committer cron |
| `vote_comment` | In program | Voting is off-chain DB today |
| `report_comment` | In program | Reports API exists off-chain |
| `moderate_comment` | In program | Admin API uses off-chain + Privy DID allowlist |

### 2.4 Committer behavior (production)

The Vercel cron (`*/5 * * * *`) runs `/api/cron/committer`:

1. Selects comments with `commitmentStatus: pending`
2. Builds a **single-leaf** `commit_batch` transaction (Merkle root = hash of comment metadata)
3. Signs with `COMMITTER_KEYPAIR` (must match app `default_batch_authority` = deployer)
4. Updates comment row to `committed` with batch PDA and tx signature

This satisfies “on-chain attestation” for indexing and proofs without requiring users to pay gas per comment.

---

## 3. Off-Chain Indexer (Comment Protocol API)

**Repository:** `COMMENTZRUS/comment-protocol`  
**Production URL:** [https://www.commentprotocol.com](https://www.commentprotocol.com)  
**Hosting:** Vercel project `comment-protocol-x5is`

### 3.1 Data model (Postgres / Prisma)

Core tables:

- `ProtocolComment` — body, target, author wallet, CID, vote counts, commitment status
- `ProtocolCommentVote` — per-user votes
- `ProtocolReport` / `ProtocolModerationAction` — reporting and admin actions
- `ProtocolApp` — registered app metadata
- `User` — linked Privy DID + optional wallet + TopNews username

### 3.2 Comment ingestion flow

1. Client builds **canonical comment v1** JSON (`protocol: comment-protocol`, `schema: comment.v1`)
2. User signs message with Solana wallet (Privy embedded or external)
3. `POST /api/v1/comments` with signature + Privy JWT
4. API verifies signature domain `COMMENT_PROTOCOL_COMMENT_V1`
5. Content pinned to IPFS (Pinata); CID stored
6. Row inserted with `commitmentStatus: pending`
7. Cron committer writes `commit_batch` to Solana

### 3.3 Canonical comment standard

Production uses the v1 schema defined in `@commentzrus/protocol-sdk`:

- `author` — Solana base58 pubkey
- `target` — `{ type, id }` (URL, domain, app thread, etc.)
- `target_hash` — SHA-256 of normalized target
- `body` — max 4,000 characters
- `signature` — Ed25519 over canonical payload

Target normalization and hashing live in `src/lib/protocol/target.ts` and `category.ts`.

---

## 4. Identity & Authentication

**Provider:** Privy (`cmmjbvjyb00uw0clg4evbs1h7`)

| Method | Status |
|--------|--------|
| Email | Live |
| Twitter / Farcaster | Live |
| Solana wallet (Phantom, Solflare, Backpack) | Live (v2 SDK + connectors) |
| Embedded Solana wallet | Live (`createOnLogin: users-without-wallets`) |

**Two identifiers in practice:**

| Identifier | Used for |
|------------|----------|
| Privy DID (`did:privy:…`) | API sessions, admin allowlist, TopNews user lookup |
| Solana wallet address | Comment signatures, on-chain author field, committer |

TopNews resolves `user.id` (Privy) → username via TopNews-API; Comment Protocol links wallet to user on first signed comment.

---

## 5. Integrator: TopNews

**Repository:** `COMMENTZRUS/TopNews`  
**URL:** [https://topnews.network](https://topnews.network)

TopNews is the first production **app** (`app_id: topnews`). It proxies comment reads/writes to Comment Protocol:

- Dev: Vite proxy `/api/comment-protocol` → localhost:3000
- Prod: `VITE_COMMENT_PROTOCOL_API_URL` → commentprotocol.com

Category hubs (Crypto, AI, Film, etc.) render protocol-backed comment threads on news items. Users connect via Privy header “Connect” and sign each comment with their Solana wallet.

**TopNews-API** (Railway) continues to serve legacy HN-style item/user data; protocol comments are the new cross-site portable layer.

---

## 6. Storage & Availability

| Store | Technology | Production |
|-------|------------|------------|
| Comment bodies | IPFS via Pinata | Live (`IPFS_PINATA_JWT`) |
| Synthetic fallback | Postgres-only fake CIDs | **Disabled** in prod (`PROTOCOL_IPFS_SYNTHETIC_FALLBACK=false`) |
| Index | Neon Postgres | Live |
| On-chain commitments | Solana `CommentBatch` PDAs | Live via cron |

Comments without retrievable IPFS content should not be considered fully verified; production is configured for real CIDs.

---

## 7. Security Posture (Production)

| Control | Implementation |
|---------|----------------|
| Cron auth | Timing-safe bearer check; `CRON_SECRET` / `COMMITTER_CRON_SECRET`; fails closed in production |
| CORS | Allowlist via `CORS_ALLOWED_ORIGINS` |
| API headers | `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy` |
| Admin moderation | Privy DID allowlist (`PROTOCOL_ADMIN_DIDS`) |
| Config creation | Factory signer only on-chain |
| Git → Vercel deploy | Requires GitHub-linked commit author |

See [SECURITY.md](./SECURITY.md) for operational runbooks.

---

## 8. Production Inventory

| Component | Location / ID |
|-----------|----------------|
| Comment Protocol web + API | www.commentprotocol.com (Vercel x5is) |
| TopNews frontend | topnews.network (Vercel) |
| TopNews API | topnews-api-production.up.railway.app |
| Solana program | `6T9t151KH4VKSVhPkmDmPp8vbqBe7Wyd8YEXnNkFZXGA` |
| Config instance | `commentzrus-prod` |
| Privy app | `cmmjbvjyb00uw0clg4evbs1h7` |

**Required env (production):**

```bash
COMMENT_PROTOCOL_PROGRAM_ID=6T9t151KH4VKSVhPkmDmPp8vbqBe7Wyd8YEXnNkFZXGA
COMMENT_PROTOCOL_CONFIG_ID=commentzrus-prod
SOLANA_RPC_URL=https://api.mainnet-beta.solana.com
COMMITTER_KEYPAIR=<deployer keypair>
CRON_SECRET=<rotated secret>
IPFS_PINATA_JWT=<pinata jwt>
NEXT_PUBLIC_PRIVY_APP_ID=<privy app id>
```

Health check: `node scripts/health-check.mjs` (14/14 checks passing post–v2 cutover).

---

## 9. Repositories & Packages

| Repo | Role |
|------|------|
| `commentzrus-ecosystem-contracts` | Anchor program, IDL, JSON schemas, `@commentzrus/protocol-sdk` |
| `comment-protocol` | Next.js API + indexer + embeds |
| `TopNews` | Primary consumer UI |
| `TopNews-API` | Legacy backend + user profiles |

**SDK:** `@commentzrus/protocol-sdk` — canonical comment helpers, signing payload, HTTP client, PDA derivations (`findConfigPda`, `findAppRegistryPda`, etc.).

---

## 10. Honest Gap Analysis

### Shipped vs whitepaper vision

| Feature | Vision doc | Production today |
|---------|------------|------------------|
| Signed comments | Yes | **Yes** |
| IPFS storage | Yes | **Yes** (Pinata) |
| Solana commitment | Merkle batches | **Single-leaf batch** per comment |
| On-chain profiles | Yes | Program only; **DB identity** in prod |
| On-chain votes | Yes | **Off-chain** Postgres votes |
| `$COMMENT` staking | Yes | **Not implemented** |
| Governance | Yes | **Not implemented** |
| Multi-app | Yes | **One app** (`topnews`) in prod config |
| Multi-config | Planned | **Yes** (v2 live) |
| Portable reputation | Yes | Schema ready; **not cross-app yet** |
| Filecoin/Arweave archive | Optional | **Not implemented** |

### Known limitations

1. **Indexer trust** — Thread ordering and votes are served from Postgres; clients trust the Comment Protocol API as indexer (standard for MVP).
2. **Committer centralization** — Deployer wallet is batch authority; users do not submit their own `commit_batch` txs yet.
3. **Devnet** — Staging config `commentzrus-staging` CI deploy is intermittent (funding/RPC); mainnet is source of truth.
4. **No on-chain migration** — v1 PDAs abandoned; historical on-chain state from v1 is not linked to v2.

---

## 11. Roadmap (Suggested Next Steps)

**Near term (infrastructure)**

1. Stabilize devnet staging instance for QA
2. Dedicated Solana RPC (Helius/QuickNode) at scale
3. End-to-end browser QA: login → comment → Pinata CID → cron commit → proof API

**Protocol (on-chain usage)**

4. Wire `create_user_profile` from client or committer prelude
5. Multi-leaf Merkle batches for gas efficiency
6. Optional `post_comment_direct` for high-value comments

**Product**

7. Second integrator app under same or new config
8. Public proof endpoint consumption in UI (“verified on Solana” badge)
9. Cross-app reputation display

**Economics (future)**

10. `$COMMENT` token design, staking, and slashing per original whitepaper
11. App-sponsored posting budgets

---

## 12. Conclusion

Comment Protocol is **past prototype**: it runs on Solana mainnet, serves production traffic on TopNews, pins real IPFS content, and commits attestations on-chain on a schedule. The v2 multi-config architecture fixes the singleton-config design flaw and allows new protocol instances without program redeploys.

The system today is best described as a **hybrid attestation protocol**: cryptographic authorship and content addressing are real; full on-chain state and token economics remain on the roadmap described in the original technical whitepaper.

For implementation details and deploy procedures, see [PRODUCTION_LAUNCH.md](./PRODUCTION_LAUNCH.md). Multi-config PDA layout is documented in `commentzrus-ecosystem-contracts/docs/MULTI_CONFIG.md`.

---

*COMMENTZRUS / Comment Protocol — June 2026*
