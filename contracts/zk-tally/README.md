# Comment Protocol RISC Zero Dual-Chain Tally Engine & Railway Prover (Option 2A)

Deterministic Rust tally core + **RISC Zero zkVM** guest (`methods/guest/`) + self-hosted **Railway HTTP prover** (`prover-server/` + `host-prover/`), mirroring `panorama-risc0-prover`.

## Architecture (Zero External Prover Vendors Required Today)

1. **Today — Self-Hosted on Railway (`RISC0_PROOF_MODE=stark`):**
   - Runs the compiled RISC Zero guest ELF directly on Railway CPU (`$0` marginal cost per proof, zero extra accounts, zero proving-bid wallets).
   - Produces a real cryptographic **RISC Zero STARK receipt** proving every Ed25519 comment/vote/delete signature, exact `unique(voter, comment_id)` deduplication, and deterministic Top-30 ranking, pinned to IPFS alongside the Option 3 Daily Tally Receipt.
2. **Later (Optional at Scale) — On-Chain Groth16 Verification:**
   - When ready to verify 260-byte Groth16 seals directly inside Solana's `usdc-prize-splitter` (`alt_bn128`) and Ethereum's `RiscZeroTallyVerifier.sol`, switch `RISC0_PROOF_MODE=groth16` on a GPU/Boundless backend without changing the Comment Protocol API, database, or dashboards.

## Deploy on Railway (3 Steps)

1. In Railway, click **New Service → GitHub Repo → `COMMENTZRUS/comment-protocol`**.
2. In **Settings → Source**, set **Root Directory** to `contracts/zk-tally` (Railway auto-detects `railway.toml` + `Dockerfile`).
3. Set one env var on Railway:
   - `RISC0_PROVER_TOKEN=<random-32-char-secret>`
4. Set two env vars on **Vercel (`comment-protocol`)**:
   - `RISC0_PROVER_URL=https://<your-railway-service>.up.railway.app`
   - `RISC0_PROVER_API_KEY=<same-random-32-char-secret>`

## HTTP Endpoints

- `GET /health` — returns `{ service, status, mode, proofMode, imageId, timestamp }`
- `POST /prove` (Bearer / `x-comment-protocol-prover-token`) — proves `{ witness: TallyWitness }` and returns `{ ok, backend: "risc0", proofHash, provingMs, receipt }`
- `POST /verify` & `POST /verify-crypto` (Bearer / `x-comment-protocol-prover-token`) — cryptographically verifies `{ seal, journalHex?, imageId? }` against the compiled guest `IMAGE_ID`

## Running Local Tests

```bash
# 1. Core deterministic tally + dual-chain journal + Solana verifier tests
cd contracts/zk-tally && cargo test

# 2. Prover HTTP server unit tests (auth, production fail-fast guards)
cd contracts/zk-tally/prover-server && cargo test
```
