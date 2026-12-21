# Comment Protocol — Standalone Community Indexer

Run your own independent Comment Protocol indexer in one command with **zero dependency on `commentprotocol.com` or Postgres**.

It syncs directly from **Solana (SPL Memo v2)**, fetches permanent manifests & comments from **Arweave** (falling back to IPFS gateways), and locally verifies:
- Every comment's **Ed25519 signature** (`COMMENT_PROTOCOL_COMMENT_V1`)
- Every **content-addressed `commentId`** (`sha256(canonicalJson(comment))`)
- Every batch's **RFC-6962 Merkle root** against the Solana on-chain Memo
- Every permissionless **Solana Force-Include** comment (`t: "fc"`) and vote (`t: "fv"`)

## Quick Start

### Node 20+ (Zero Dependencies)
```bash
cd indexer
npm test          # Run offline cryptographic self-test
npm start         # Start HTTP API on http://localhost:8787
```

### Docker Compose
```bash
cd indexer
docker compose up -d
```

## Point Your Browser Extension (`v0.6.0+`) at This Indexer
Open the Comment Protocol side panel → click **⚙ Settings** → set **Custom Indexer URL** to your indexer URL (e.g. `https://indexer.yourdomain.com`). The extension will fetch threads from your node and still verify every Ed25519 signature and Merkle proof locally in your browser.

## Endpoints
- `GET /health` — Sync status, watched Solana addresses, and counts
- `GET /api/v1/thread/:targetHash?appId=extension` — Verified comment tree
- `GET /api/v1/comment/:commentId/proof` — Full Merkle proof + Solana TX + Arweave URL
- `GET /api/v1/pools/:topicType/:topicKey/receipts` — Verified daily Top-30 tally receipts
