# Security checklist — Comment Protocol production

## Vercel projects

Production **`www.commentprotocol.com`** is deployed from **`comment-protocol-x5is`**, not the local CLI default `comment-protocol`. All production secrets must exist on **x5is** (Dashboard → Project → Environment Variables).

## Cron / committer

- `CRON_SECRET` — **required** in Vercel Production (Vercel cron sends `Authorization: Bearer …`)
- `COMMITTER_CRON_SECRET` — optional duplicate for manual triggers (`curl -H "Authorization: Bearer …"`)
- `/api/cron/committer` returns **401** without a valid bearer token
- Never commit secrets to git

## Privy

- `PRIVY_APP_SECRET` only on server; `NEXT_PUBLIC_PRIVY_APP_ID` is public
- Dashboard: allow origins `https://topnews.network`, `https://commentprotocol.com`

## CORS (v1 API)

- `CORS_ALLOWED_ORIGINS` — comma-separated; unknown origins do **not** get `Access-Control-Allow-Origin`
- Defaults include TopNews + commentprotocol.com

## Protocol admin

- `PROTOCOL_ADMIN_DIDS` — comma-separated Privy DIDs for `/api/admin/protocol/moderate`
- Empty list = no admins (fail closed)

## IPFS

- `IPFS_PINATA_JWT` — rotate if exposed; store only in Vercel
- `PROTOCOL_IPFS_SYNTHETIC_FALLBACK=false` in production when Pinata is configured

## Solana keys

- `COMMITTER_KEYPAIR` — deployer wallet used at `register_app` (upgrade authority)
- GitHub Actions: `SOLANA_DEPLOYER_KEYPAIR`, `ANCHOR_PROGRAM_KEYPAIR` as repo secrets only

## Verify after deploy

```bash
node scripts/health-check.mjs
curl -s https://commentprotocol.com/api/cron/committer   # expect 401
```
