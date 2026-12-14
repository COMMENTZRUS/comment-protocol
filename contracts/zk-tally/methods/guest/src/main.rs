//! RISC Zero zkVM Guest Program for Comment Protocol Daily Top-30 Tally.
//!
//! Reads a `TallyWitness` (Option 3 signed comments, signed votes, and signed
//! author deletes for an epoch), verifies all Ed25519 signatures and exact
//! `unique(voter, comment_id)` deduplication, and commits the canonical
//! 1,989-byte dual-chain binary journal readable by BOTH:
//! - Ethereum: `contracts/multisplitter/eth/contracts/RiscZeroTallyVerifier.sol`
//! - Solana:   `contracts/zk-tally/src/solana_verifier.rs` -> `usdc-prize-splitter`

use comment_protocol_zk_tally::{
    compute_verified_top30,
    journal::encode_journal,
    TallyWitness,
};
use risc0_zkvm::guest::env;

fn main() {
    let witness: TallyWitness = env::read();
    let public_values = compute_verified_top30(&witness)
        .expect("tally witness verification failed inside RISC Zero guest");
    let journal_bytes =
        encode_journal(&public_values).expect("failed to encode canonical dual-chain journal");
    env::commit_slice(&journal_bytes);
}
