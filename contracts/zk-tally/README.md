# Comment Protocol RISC Zero Dual-Chain Tally Engine (Option 2A)

Deterministic Rust tally core + **RISC Zero zkVM** guest (`methods/guest/`) that produces **one daily Groth16 proof** via Bonsai or Boundless verified on **both Ethereum and Solana**.

## One Daily Proof → Dual-Chain Verification

1. **Option 3 Input Log (Live):** Signed comments (`comment.v1`), signed votes (`vote.v1`), and signed author deletes (`delete.v1`) are batch-pinned to IPFS and anchored on Solana via SPL Memo v2, producing a daily `comment-protocol-tally-receipt.v1` + `dailyVoteRoot`.
2. **RISC Zero Guest (`methods/guest/src/main.rs`):** Reads `TallyWitness`, verifies every Ed25519 signature, enforces exact `unique(voter, comment_id)` deduplication, excludes self-votes & author tombstones, ranks Top 30 deterministically (`score DESC, comment_count DESC, wallet ASC`), and commits a canonical **1,989-byte dual-chain binary journal** (`src/journal.rs`) containing both each winner's 32-byte Solana pubkey and 20-byte EVM payout address.
3. **Ethereum Verifier (`contracts/multisplitter/eth/contracts/RiscZeroTallyVerifier.sol`):** Calls RISC Zero's canonical `IRiscZeroVerifier.verify(seal, imageId, sha256(journal))`, decodes the 1,989-byte journal, enforces monotonic epochs, and records the proven Top-30 EVM winners for `@ftdp/eth-splitter` v2.
4. **Solana Verifier (`src/solana_verifier.rs`):** Parses the exact same 260-byte RISC Zero Groth16 seal + computes the canonical RISC Zero `ReceiptClaim` digest and 5 BN254 Groth16 public inputs for Solana's native `alt_bn128` verifier inside `usdc-prize-splitter::sync_shares_with_risc0_proof`.

## Running Native Unit & Parity Tests
```bash
cd contracts/zk-tally
cargo test
```

## Mainnet Safety Gate
Live mainnet `usdc-prize-splitter` (`DtrDjzhjvxR3kRj5b9ss8xZ5YGSJxvzUBuQ7ffQBRJhB`) is **not modified** until the RISC Zero Groth16 instruction is tested end-to-end on Solana Devnet and explicitly approved for upgrade.
