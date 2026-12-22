# Comment Protocol — Current State Architecture

**Document type:** Production status & technical architecture (as deployed)  
**Version:** 3.0 (3-Phase Decentralization)  
**Date:** December 2026  
**Networks:** Solana Mainnet-Beta + Arweave (ArDrive Turbo) + Ethereum USDC  
**Primary L2 integrators:** TopNews (`topnews.network`), Streamy (`streamytv.xyz`), RateMyVideo (`ratemy.video`)

For the plain-English overview, see [COMMENT_PROTOCOL_WHITEPAPER.md](./COMMENT_PROTOCOL_WHITEPAPER.md) (rendered live at `/whitepaper`).

---

## Executive Summary

Comment Protocol runs a **3-Phase Decentralized Stack** combining fast Postgres indexing with permanent Arweave + Solana data availability, censorship-resistant L1 Force-Include, a zero-dependency open-source Community Indexer, a browser-side Verifying Light Client (`v0.6.0`), and Devnet-ready on-chain RISC Zero BN254 Groth16 settlement:

### Live in Production Today
- **Deterministic Content-Addressed Comment IDs:** New comments derive `id = sha256(canonicalJson(signedComment))` (64-char hex), coexisting seamlessly with legacy CUIDs.
- **1-Click Ed25519 Signing:** Both web and browser extension sign comments, votes, author deletes, and moderation actions with zero wallet popups (delegated session keys / Privy embedded & external wallets).
- **Permanent Arweave DA + IPFS + Solana SPL Memo v2 (Every 10 min):** `/api/cron/committer` embeds full signed `CanonicalCommentV1` payloads inside Arweave batch manifests (uploaded via **ArDrive Turbo** ANS-104 Solana Ed25519 signing — free for `< 100 KB`), dual-pins to Pinata IPFS, and stamps `(merkleRoot, manifestCid, arweaveTxId)` onto Solana SPL Memo v2 (`MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr`) with the Force-Include inbox address attached for O(1) discovery.
- **Permissionless Solana L1 Force-Include Escape Hatch:** Compact `<= 566B` SPL Memo v2 formats for forced comments (`t: "fc"`) and forced votes (`t: "fv"`), backed by `POST /api/v1/force-include/prepare`, `POST /api/v1/force-include/ingest`, and automated finalized-commitment backward pagination inside `/api/cron/committer`.
- **Standalone Zero-Dependency Community Indexer (`indexer/`):** Pure Node 20+ server + Docker Compose (`docker compose up -d`) that rebuilds threads, votes, deletes, moderation labels, and daily tally receipts **purely from Solana + Arweave + IPFS** with zero Postgres or `commentprotocol.com` dependency.
- **Browser Extension `v0.6.0` Verifying Light Client:** Verifies Ed25519 signatures, active-page `targetHash`, and RFC-6962 `leafHash` + Merkle proofs locally in the browser; isolates Bearer tokens strictly to first-party origin; supports Custom Community Indexer URLs; runs a local Censorship Watchdog with 1-click Solana Force-Include.
- **Unified L1 USDC Prize Pools & 3-Bucket Wallets:** Constant-time on-chain Solana Multi-Splitter (`DtrDjzhjvxR3kRj5b9ss8xZ5YGSJxvzUBuQ7ffQBRJhB`) and Ethereum `MultiSplitter` distributing **1% daily (08:00 UTC)** to the Top 30 commenters (96.5% to pools / 3.5% protocol fee), unified with TopNews board pools and 3-bucket USDC wallets (`Comment Earnings`, `Reputation`, `Tip Jar`).
- **Auditable Daily Tally Receipts + Optional Self-Hosted Railway RISC Zero Prover:** Every daily distribution archives a `comment-protocol-tally-receipt.v1` to Arweave + IPFS + Solana Memo v2, with optional self-hosted CPU RISC Zero proving (`contracts/zk-tally/`).

### Built & Audited — Staged for Devnet Rollout Before Mainnet Upgrade
- **Phase 3 On-Chain BN254 Groth16 Settlement (`usdc-prize-splitter`):**
  - Chunked `ProofBuffer` staging PDA (`init_proof_buffer` → `write_journal_chunk` ≤ 800B → `submit_risc0_epoch_proof`) solving Solana's 1,232-byte MTU limit.
  - Native `solana-bn254` (`alt_bn128`) Groth16 pairing verification over the 1,989-byte dual-chain journal.
  - Write-once `EpochBatchRegistry` PDA + `epoch_to_unix_day` future-epoch guard.
  - Permissionless `clear_previous_epoch_shares_chunk`, `apply_proven_shares_chunk`, and `drip_daily_zk`.
  - Irreversible `set_zk_enforced(true)` blocking admin `set_user_shares`, `set_user_shares_batch`, and owner recovery while keeping `pool.owner` intact for keeper/BPS governance.
  - Audited by a 4-agent swarm (22/22 `usdc-prize-splitter` Rust tests & 9/9 `zk-tally` Rust tests passing; exact mainnet account layouts preserved).

---

## System Architecture

```text
┌────────────────────────────────────────────────────────────────────────────┐
│  Clients (Zero Wallet Popups · Local Ed25519 & Merkle Verification)        │
│  • Browser Extension v0.6.0 (Chrome/Brave/Edge/Opera/Firefox Light Client) │
│  • www.commentprotocol.com (Next.js) · topnews.network (L2) · embed.js     │
└───────────────┬─────────────────────────────────────────┬──────────────────┘
                │ HTTPS (or Custom Community Indexer)     │ Escape Hatch (optional)
                ▼                                         ▼
┌───────────────────────────────────────┐   ┌────────────────────────────────┐
│ Comment Protocol API (Vercel + Neon)  │   │ Solana Mainnet-Beta (L1)       │
│ • /api/v1/comments, /thread, /proof   │   │ • SPL Memo v2 (10-min roots +  │
│ • /api/v1/force-include/{prepare,in…} │◄─►│   Arweave/IPFS pointers +      │
│ • /api/cron/committer (10 min)        │   │   permissionless fc/fv memos)  │
│ • /api/cron/distribute-pools (daily)  │   │ • Multi-Splitter USDC Vaults   │
└───────────────┬───────────────────────┘   │   (DtrDjzhj... / Phase 3 ZK)   │
                │ Dual-Pin (ANS-104 + CID)  └───────────────┬────────────────┘
                ▼                                           │
┌───────────────────────────────────────┐                   │
│ Permanent DA: Arweave (ArDrive Turbo) │◄──────────────────┘
│ + IPFS (Pinata)                       │   Anyone can rebuild 100% of state:
│ • Full signed comment batch archives  │   ┌────────────────────────────────┐
│ • Signed vote/delete/mod bundles      │──►│ Open-Source Community Indexer  │
│ • Daily Tally Receipts & RISC0 proofs │   │ (indexer/ · 0 DB · 1 command)  │
└───────────────────────────────────────┘   └────────────────────────────────┘
```

---

## Key Environment Variables (Production)

```bash
# Solana Anchoring & Prize Pools
SOLANA_RPC_URL=<mainnet rpc>
PRIVY_SOLANA_WALLET_ID=<privy server wallet> # or COMMITTER_KEYPAIR
FORCE_INCLUDE_INBOX_PUBKEY=4gABtW8PD8chWvGgW32KxHMPF3L4rv2qqSRUFY96XSet

# Permanent Arweave DA (ArDrive Turbo — $0 for uploads < 100 KB, no AR tokens needed)
ARWEAVE_SOLANA_KEYPAIR=<dedicated solana keypair>
ARWEAVE_GATEWAY_URL=https://arweave.net

# IPFS Secondary Pinning
IPFS_PINATA_JWT=<pinata jwt>
PROTOCOL_IPFS_SYNTHETIC_FALLBACK=false

# Optional Self-Hosted Railway RISC Zero Prover
RISC0_PROVER_URL=https://<your-prover>.up.railway.app
RISC0_PROVER_API_KEY=<dedicated prover api key>
RISC0_EXPECTED_IMAGE_ID=<64-hex compiled guest image id>
```
