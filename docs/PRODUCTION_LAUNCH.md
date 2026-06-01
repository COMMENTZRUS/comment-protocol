# Production deploy checklist — Comment Protocol + TopNews aggregator

## Local dev stack

```bash
# Terminal 1 — Postgres (requires Docker)
cd comment-protocol
docker compose up -d
cp .env.example .env   # set DATABASE_URL from docker-compose defaults

npx prisma migrate deploy
npm run db:seed
npm run dev            # http://localhost:3000

# Terminal 2 — TopNews (proxies /api/comment-protocol → localhost:3000)
cd TopNews
npm run dev            # http://localhost:5173
```

TopNews dev uses `/api/comment-protocol` (Vite proxy) so comment fetches avoid CORS without extra config.

```bash
cd comment-protocol
npx prisma migrate deploy
npm run db:seed
```

Required env vars (see `.env.example`):

- `DATABASE_URL`, `NEXT_PUBLIC_PRIVY_APP_ID`, `PRIVY_APP_SECRET`
- `IPFS_PINATA_JWT`, `CORS_ALLOWED_ORIGINS`
- `SOLANA_RPC_URL` — production: `https://api.mainnet-beta.solana.com` (Helius/QuickNode recommended at scale)
- `MODERATION_UI_ENABLED` — default **unset/false**. Keep off until moderation UI is deliberately launched. Backend moderation APIs work regardless.
- `COMMENT_PROTOCOL_PROGRAM_ID` — `6T9t151KH4VKSVhPkmDmPp8vbqBe7Wyd8YEXnNkFZXGA`
- `COMMENT_PROTOCOL_CONFIG_ID` — `commentzrus-prod` (mainnet) / `commentzrus-staging` (devnet)
- `COMMITTER_KEYPAIR` — **must be the deployer wallet** used at `register_app` (`default_batch_authority` on chain)
- `COMMITTER_CRON_SECRET` (manual cron trigger; Vercel cron uses `CRON_SECRET`)
- `CRON_SECRET` — required for Vercel cron auth (`Authorization: Bearer …`)
- `IPFS_PINATA_JWT` — real IPFS CIDs in production; set `PROTOCOL_IPFS_SYNTHETIC_FALLBACK=false` once Pinata works
- `PROTOCOL_ADMIN_DIDS`

## TopNews (Vercel)

- `VITE_COMMENT_PROTOCOL_API_URL=https://commentprotocol.com`
- `VITE_PRIVY_APP_ID` or `NEXT_PUBLIC_PRIVY_APP_ID` (same app as comment-protocol)

## TopNews-API (Railway)

- `COMMENT_PROTOCOL_BASE_URL=https://commentprotocol.com`
- `TOPNEWS_PUBLIC_ORIGIN=https://topnews.network`

## Solana program

```bash
cd commentzrus-ecosystem-contracts
bash scripts/deploy-mainnet.sh devnet   # then mainnet
```

## Privy dashboard

- Allow origins: `topnews.network`, `commentprotocol.com`, localhost
- Enable Solana embedded wallets on both apps

## Production hardening checklist

- [x] `COMMITTER_KEYPAIR` = deployer wallet (`6Zcv...`) used at `register_app` — **not** a separate committer wallet
- [x] `SOLANA_RPC_URL` = mainnet (`https://api.mainnet-beta.solana.com`; Helius/QuickNode recommended at scale)
- [x] `COMMENT_PROTOCOL_PROGRAM_ID` = `6T9t151KH4VKSVhPkmDmPp8vbqBe7Wyd8YEXnNkFZXGA`
- [ ] `COMMENT_PROTOCOL_CONFIG_ID` = `commentzrus-prod` on Vercel Production (after v2 program upgrade + init)
- [x] On-chain `commit_batch` via committer cron (`vercel.json` every 5 min)
- [x] `IPFS_PINATA_JWT` set → `PROTOCOL_IPFS_SYNTHETIC_FALLBACK=false` in Vercel Production
- [ ] Preview (`testing` branch): copy `PRIVY_APP_SECRET` / `COMMITTER_CRON_SECRET` from Production in Vercel UI

```bash
node scripts/verify-production.mjs
```

## Sync Josh/Jon shared workspace

After pushing `COMMENTZRUS/*`:

```powershell
.\scripts\sync-shared-workspace.ps1
```

Repos live under `C:\Users\pm\dev-testing` on branch `testing`.

## Smoke test

1. Open `/degen/item/:id` on TopNews — post comment (Privy Solana sign)
2. Verify thread renders in existing HN-style UI
3. Vote on comment — score updates
4. Category `/degen/comments` lists recent protocol comments
5. User profile unified comments includes protocol entries
6. Wait for committer cron (~5 min) or call `GET /api/cron/committer` with `Authorization: Bearer $COMMITTER_CRON_SECRET`
