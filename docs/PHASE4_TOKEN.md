# Phase 4 — `$COMMENT` Token (Planning Only)

**Status:** Not launched. Do not deploy token economics until Phase 1–3 behavior loops are validated in production.

## Preconditions

- Comment → IPFS → Merkle batch → Solana proof loop stable (see `scripts/e2e-proof.mjs`)
- Reputation passport, tipping, and verified-human filters used in TopNews
- Staked claims (reputation-backed) tested via latent API before on-chain stake
- Moderation backend proven via recommendation API — UI still off until `MODERATION_UI_ENABLED=true`

## Intended uses

| Use | Description |
|-----|-------------|
| Staking | Back high-trust comments on-chain (extends `ProtocolStakedClaim`) |
| Slashing | Penalize spam/fraud; ties to latent appeals API |
| Rewards | Pay useful commenters and moderators from emissions |
| App budgets | Apps subsidize comments on their threads |
| Governance | Policy and treasury via DAO |
| Fee routing | Protocol / app / creator splits (extends tip fee model) |
| Boosts | Paid visibility, reputation-constrained |

## Schema additions (future)

- `ProtocolTokenStake` — on-chain stake amount, mint, tx signature
- `ProtocolEmissionEpoch` — reward distribution windows
- `ProtocolSlashEvent` — links stake → appeal → slash tx

## On-chain (commentzrus-ecosystem-contracts)

- Stake instruction on comment leaf
- Slash with moderator quorum or app policy
- Emission vault PDA per app config

## Launch checklist

1. Security audit on stake/slash instructions
2. Testnet dry run with fake mint
3. Treasury multisig + emission schedule published
4. Integrator docs for stake badge (trust UX, not moderation)
5. No farming incentives — reward verified useful participation only

*COMMENTZRUS — June 2026. Planning doc only; no token deployment.*
