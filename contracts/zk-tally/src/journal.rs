//! Fixed-layout binary journal encoding for dual-chain (Ethereum + Solana) RISC Zero verification.
//!
//! Layout (exact 1,989 bytes, big-endian integers):
//! - `[0..4]`      `epoch_yyyymmdd` (`u32`, e.g. `20261214`)
//! - `[4..36]`     `pool_topic_hash` (`[u8; 32]`)
//! - `[36..68]`    `daily_vote_root` (`[u8; 32]`)
//! - `[68]`        `winner_count` (`u8`, `0..=30`)
//! - `[69..1989]`  30 fixed 64-byte winner slots:
//!     - `[+0..+32]`  `solana_pubkey` (`[u8; 32]`)
//!     - `[+32..+52]` `evm_address` (`[u8; 20]`, all zeroes if commenter has no ETH address)
//!     - `[+52..+60]` `score` (`u64` big-endian)
//!     - `[+60..+64]` `comment_count` (`u32` big-endian)
//!
//! Both `RiscZeroTallyVerifier.sol` (Ethereum) and `solana-verifier` (Solana) decode this
//! exact byte layout and verify `sha256(journal)` against the single RISC Zero Groth16 seal.

use crate::{sha256_bytes, RankedWinner, TallyPublicValues, MAX_TOP_N};

pub const JOURNAL_HEADER_LEN: usize = 4 + 32 + 32 + 1; // 69 bytes
pub const WINNER_SLOT_LEN: usize = 32 + 20 + 8 + 4; // 64 bytes
pub const JOURNAL_TOTAL_LEN: usize = JOURNAL_HEADER_LEN + MAX_TOP_N * WINNER_SLOT_LEN; // 1,989 bytes

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DecodedWinnerSlot {
    pub solana_pubkey: [u8; 32],
    pub evm_address: [u8; 20],
    pub score: u64,
    pub comment_count: u32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DecodedJournal {
    pub epoch_yyyymmdd: u32,
    pub pool_topic_hash: [u8; 32],
    pub daily_vote_root: [u8; 32],
    pub winners: Vec<DecodedWinnerSlot>,
}

/// Parses `"YYYY-MM-DD"` into `u32` (`20261214`).
pub fn parse_epoch_yyyymmdd(epoch_date: &str) -> Result<u32, &'static str> {
    let digits: String = epoch_date.chars().filter(|c| c.is_ascii_digit()).collect();
    if digits.len() != 8 {
        return Err("epoch_date must be YYYY-MM-DD");
    }
    digits.parse::<u32>().map_err(|_| "invalid epoch_date")
}

/// Encodes `TallyPublicValues` into the canonical 1,989-byte dual-chain RISC Zero journal.
pub fn encode_journal(pv: &TallyPublicValues) -> Result<[u8; JOURNAL_TOTAL_LEN], &'static str> {
    let epoch_num = parse_epoch_yyyymmdd(&pv.epoch_date)?;
    if pv.winners.len() > MAX_TOP_N {
        return Err("winners exceed MAX_TOP_N");
    }

    let mut buf = [0u8; JOURNAL_TOTAL_LEN];
    buf[0..4].copy_from_slice(&epoch_num.to_be_bytes());
    buf[4..36].copy_from_slice(&pv.pool_topic_hash);
    buf[36..68].copy_from_slice(&pv.daily_vote_root);
    buf[68] = pv.winners.len() as u8;

    for (idx, w) in pv.winners.iter().enumerate() {
        write_winner_slot(&mut buf, idx, w);
    }
    Ok(buf)
}

fn write_winner_slot(buf: &mut [u8; JOURNAL_TOTAL_LEN], idx: usize, w: &RankedWinner) {
    let off = JOURNAL_HEADER_LEN + idx * WINNER_SLOT_LEN;
    buf[off..off + 32].copy_from_slice(&w.wallet_bytes);
    buf[off + 32..off + 52].copy_from_slice(&w.evm_address);
    let clamped_score = if w.score < 0 { 0u64 } else { w.score as u64 };
    buf[off + 52..off + 60].copy_from_slice(&clamped_score.to_be_bytes());
    buf[off + 60..off + 64].copy_from_slice(&w.comment_count.to_be_bytes());
}

/// Decodes a 1,989-byte canonical RISC Zero journal back into typed fields.
pub fn decode_journal(bytes: &[u8]) -> Result<DecodedJournal, &'static str> {
    if bytes.len() != JOURNAL_TOTAL_LEN {
        return Err("invalid journal length");
    }
    let epoch_yyyymmdd = u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]);
    let mut pool_topic_hash = [0u8; 32];
    pool_topic_hash.copy_from_slice(&bytes[4..36]);
    let mut daily_vote_root = [0u8; 32];
    daily_vote_root.copy_from_slice(&bytes[36..68]);
    let count = bytes[68] as usize;
    if count > MAX_TOP_N {
        return Err("winner_count exceeds MAX_TOP_N");
    }

    let mut winners = Vec::with_capacity(count);
    for idx in 0..count {
        let off = JOURNAL_HEADER_LEN + idx * WINNER_SLOT_LEN;
        let mut solana_pubkey = [0u8; 32];
        solana_pubkey.copy_from_slice(&bytes[off..off + 32]);
        let mut evm_address = [0u8; 20];
        evm_address.copy_from_slice(&bytes[off + 32..off + 52]);
        let score = u64::from_be_bytes([
            bytes[off + 52],
            bytes[off + 53],
            bytes[off + 54],
            bytes[off + 55],
            bytes[off + 56],
            bytes[off + 57],
            bytes[off + 58],
            bytes[off + 59],
        ]);
        let comment_count = u32::from_be_bytes([
            bytes[off + 60],
            bytes[off + 61],
            bytes[off + 62],
            bytes[off + 63],
        ]);
        winners.push(DecodedWinnerSlot {
            solana_pubkey,
            evm_address,
            score,
            comment_count,
        });
    }

    Ok(DecodedJournal {
        epoch_yyyymmdd,
        pool_topic_hash,
        daily_vote_root,
        winners,
    })
}

/// SHA-256 digest of the canonical journal committed in RISC Zero Groth16 receipts.
pub fn journal_digest(journal_bytes: &[u8]) -> [u8; 32] {
    sha256_bytes(journal_bytes)
}
