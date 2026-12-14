//! Fixed-layout binary journal encoding for dual-chain (Ethereum + Solana) RISC Zero verification.
//!
//! Layout (exact 1,989 bytes, big-endian integers):
//! - `[0..4]`      `epoch_yyyymmdd` (`u32`, validated Gregorian calendar YYYYMMDD, e.g. `20261214`)
//! - `[4..36]`     `pool_topic_hash` (`[u8; 32]`)
//! - `[36..68]`    `daily_vote_root` (`[u8; 32]`)
//! - `[68]`        `winner_count` (`u8`, `0..=30`)
//! - `[69..1989]`  30 fixed 64-byte winner slots (unused trailing slots MUST be zeroed):
//!     - `[+0..+32]`  `solana_pubkey` (`[u8; 32]`)
//!     - `[+32..+52]` `evm_address` (`[u8; 20]`, all zeroes if commenter has no verified ETH binding)
//!     - `[+52..+60]` `score` (`u64` big-endian, strictly > 0)
//!     - `[+60..+64]` `comment_count` (`u32` big-endian, strictly > 0)

use crate::{sha256_bytes, RankedWinner, TallyPublicValues, MAX_TOP_N};
use std::collections::BTreeSet;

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

/// Validates a Gregorian calendar `YYYYMMDD` integer (year in `2024..=2100`).
pub fn is_valid_epoch_yyyymmdd(epoch: u32) -> bool {
    let year = epoch / 10_000;
    let month = (epoch / 100) % 100;
    let day = epoch % 100;
    if !(2024..=2100).contains(&year) || !(1..=12).contains(&month) || day == 0 {
        return false;
    }
    let is_leap = (year % 4 == 0 && year % 100 != 0) || (year % 400 == 0);
    let max_day = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => if is_leap { 29 } else { 28 },
        _ => return false,
    };
    day <= max_day
}

/// Strictly parses `"YYYY-MM-DD"` into a validated Gregorian `u32` (`20261214`).
pub fn parse_epoch_yyyymmdd(epoch_date: &str) -> Result<u32, &'static str> {
    let b = epoch_date.as_bytes();
    if b.len() != 10 || b[4] != b'-' || b[7] != b'-' {
        return Err("epoch_date must match exact YYYY-MM-DD");
    }
    let y: u32 = epoch_date[0..4].parse().map_err(|_| "invalid year")?;
    let m: u32 = epoch_date[5..7].parse().map_err(|_| "invalid month")?;
    let d: u32 = epoch_date[8..10].parse().map_err(|_| "invalid day")?;
    let epoch = y * 10_000 + m * 100 + d;
    if !is_valid_epoch_yyyymmdd(epoch) {
        return Err("epoch_date out of valid Gregorian calendar bounds");
    }
    Ok(epoch)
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

    let mut seen_sol = BTreeSet::new();
    let mut seen_evm = BTreeSet::new();
    for (idx, w) in pv.winners.iter().enumerate() {
        if w.wallet_bytes == [0u8; 32] {
            return Err("zero solana pubkey in winners");
        }
        if !seen_sol.insert(w.wallet_bytes) {
            return Err("duplicate solana pubkey in winners");
        }
        if w.evm_address != [0u8; 20] && !seen_evm.insert(w.evm_address) {
            return Err("duplicate evm address in winners");
        }
        if w.score <= 0 || w.comment_count == 0 {
            return Err("winner must have strictly positive score and comment_count");
        }
        write_winner_slot(&mut buf, idx, w)?;
    }
    Ok(buf)
}

fn write_winner_slot(
    buf: &mut [u8; JOURNAL_TOTAL_LEN],
    idx: usize,
    w: &RankedWinner,
) -> Result<(), &'static str> {
    if w.score <= 0 {
        return Err("negative or zero winner score");
    }
    let off = JOURNAL_HEADER_LEN + idx * WINNER_SLOT_LEN;
    buf[off..off + 32].copy_from_slice(&w.wallet_bytes);
    buf[off + 32..off + 52].copy_from_slice(&w.evm_address);
    buf[off + 52..off + 60].copy_from_slice(&(w.score as u64).to_be_bytes());
    buf[off + 60..off + 64].copy_from_slice(&w.comment_count.to_be_bytes());
    Ok(())
}

/// Decodes and strictly validates a 1,989-byte canonical RISC Zero journal.
pub fn decode_journal(bytes: &[u8]) -> Result<DecodedJournal, &'static str> {
    if bytes.len() != JOURNAL_TOTAL_LEN {
        return Err("invalid journal length");
    }
    let epoch_yyyymmdd = u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]);
    if !is_valid_epoch_yyyymmdd(epoch_yyyymmdd) {
        return Err("invalid Gregorian epoch_yyyymmdd");
    }
    let mut pool_topic_hash = [0u8; 32];
    pool_topic_hash.copy_from_slice(&bytes[4..36]);
    let mut daily_vote_root = [0u8; 32];
    daily_vote_root.copy_from_slice(&bytes[36..68]);
    let count = bytes[68] as usize;
    if count > MAX_TOP_N {
        return Err("winner_count exceeds MAX_TOP_N");
    }

    // Enforce zero-padding on all unused trailing winner slots
    let trailing_start = JOURNAL_HEADER_LEN + count * WINNER_SLOT_LEN;
    if bytes[trailing_start..].iter().any(|&b| b != 0) {
        return Err("non-zero trailing bytes in unused winner slots");
    }

    let mut winners = Vec::with_capacity(count);
    let mut seen_sol = BTreeSet::new();
    let mut seen_evm = BTreeSet::new();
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
        if solana_pubkey == [0u8; 32] || !seen_sol.insert(solana_pubkey) {
            return Err("zero or duplicate solana pubkey");
        }
        if evm_address != [0u8; 20] && !seen_evm.insert(evm_address) {
            return Err("duplicate evm address");
        }
        if score == 0 || comment_count == 0 {
            return Err("winner must have positive score and comment_count");
        }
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
