# Comment Protocol ZK Tally Engine (Option 2A)

Deterministic Rust tally core designed to compile both natively (`cargo test`) and as an **SP1 zkVM** guest program that proves daily Top-30 Multi-Splitter rankings over Option 3's signed IPFS/Solana batches.

## How Option 3 Feeds Option 2A
1. Option 3 pins signed comments (`comment.v1`), signed votes (`vote.v1`), and signed author deletes (`delete.v1`) to IPFS and anchors their RFC-6962 Merkle roots on Solana via SPL Memo v2.
2. Once daily (`08:00 UTC`), `/api/cron/distribute-pools` pins a `comment-protocol-tally-receipt.v1` containing `dailyVoteRoot` and the epoch's batch CIDs.
3. The Option 2A prover loads those exact IPFS batches as a `TallyWitness`, runs `compute_verified_top30(&witness)` inside SP1 zkVM (with Ed25519 precompiles), and produces a single Groth16 proof committing `TallyPublicValues(epoch_date, pool_topic_hash, daily_vote_root, top30_wallets)`.
4. On Solana, `usdc-prize-splitter::sync_shares_with_zk_proof` verifies that Groth16 proof (~200k CU via `sp1-solana`) and permissionlessly updates the 30 Multi-Splitter slots + triggers the 1% daily drip.

## Running Native Parity Tests
```bash
cd contracts/zk-tally
cargo test
```

## Mainnet Safety Gate
Live mainnet `usdc-prize-splitter` (`DtrDjzhjvxR3kRj5b9ss8xZ5YGSJxvzUBuQ7ffQBRJhB`) is **not modified** until the SP1 Groth16 verifier instruction is tested end-to-end on Solana Devnet and explicitly approved for upgrade.
