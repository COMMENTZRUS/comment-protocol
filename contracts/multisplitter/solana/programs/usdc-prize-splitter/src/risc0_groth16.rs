//! On-chain RISC Zero Groth16 (BN254 / `alt_bn128`) verifier & 1,989-byte dual-chain journal decoder
//! for `usdc-prize-splitter` (Phase 3 Trustless Settlement).
//!
//! Matches `contracts/zk-tally/src/journal.rs` and `contracts/zk-tally/src/solana_verifier.rs`
//! byte-for-byte so the exact same daily RISC Zero Groth16 proof works on both Solana & Ethereum.

use anchor_lang::prelude::*;
use anchor_lang::solana_program::hash::hashv;
use solana_bn254::prelude::{alt_bn128_addition, alt_bn128_multiplication, alt_bn128_pairing};

pub const RISC0_GROTH16_SEAL_LEN: usize = 260; // 4-byte selector + 64 (A) + 128 (B) + 64 (C)
pub const MAX_TOP_WINNERS: usize = 30;
pub const JOURNAL_HEADER_LEN: usize = 4 + 32 + 32 + 1; // 69 bytes
pub const WINNER_SLOT_LEN: usize = 32 + 20 + 8 + 4; // 64 bytes
pub const JOURNAL_TOTAL_LEN: usize = JOURNAL_HEADER_LEN + MAX_TOP_WINNERS * WINNER_SLOT_LEN; // 1,989 bytes

/// BN254 base field prime p = 21888242871839275222246405745257275088696311157297823662689037894645226208583
const BN254_FQ_MODULUS: [u8; 32] = [
    0x30, 0x64, 0x4e, 0x72, 0xe1, 0x31, 0xa0, 0x29, 0xb8, 0x50, 0x45, 0xb6, 0x81, 0x81, 0x58, 0x5d,
    0x97, 0x81, 0x6a, 0x91, 0x68, 0x71, 0xca, 0x8d, 0x3c, 0x20, 0x8c, 0x16, 0xd8, 0x7c, 0xfd, 0x47,
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DecodedJournalOnChain {
    pub epoch_yyyymmdd: u32,
    pub pool_topic_hash: [u8; 32],
    pub daily_vote_root: [u8; 32],
    pub winner_count: u8,
    pub winners: [Pubkey; MAX_TOP_WINNERS],
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, PartialEq, Eq)]
pub struct Groth16VerifyingKeyData {
    pub alpha_g1: [u8; 64],
    pub beta_g2: [u8; 128],
    pub gamma_g2: [u8; 128],
    pub delta_g2: [u8; 128],
    /// 6 G1 points for the 5 RISC Zero Groth16 public inputs: IC[0] .. IC[5].
    pub ic: [[u8; 64]; 6],
}

impl Groth16VerifyingKeyData {
    pub const LEN: usize = 64 + 128 * 3 + 64 * 6; // 832 bytes
}

pub fn sha256_slices(slices: &[&[u8]]) -> [u8; 32] {
    hashv(slices).to_bytes()
}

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

/// Strictly decodes and validates the 1,989-byte dual-chain RISC Zero tally journal.
pub fn decode_journal_strict(bytes: &[u8]) -> std::result::Result<DecodedJournalOnChain, &'static str> {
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
    if count > MAX_TOP_WINNERS {
        return Err("winner_count exceeds 30");
    }

    let trailing_start = JOURNAL_HEADER_LEN + count * WINNER_SLOT_LEN;
    if bytes[trailing_start..].iter().any(|&b| b != 0) {
        return Err("non-zero trailing bytes in unused winner slots");
    }

    let mut winners = [Pubkey::default(); MAX_TOP_WINNERS];
    for idx in 0..count {
        let off = JOURNAL_HEADER_LEN + idx * WINNER_SLOT_LEN;
        let mut pk_bytes = [0u8; 32];
        pk_bytes.copy_from_slice(&bytes[off..off + 32]);
        if pk_bytes == [0u8; 32] {
            return Err("zero solana pubkey in winners");
        }
        let pk = Pubkey::new_from_array(pk_bytes);
        for prev in &winners[..idx] {
            if *prev == pk {
                return Err("duplicate solana pubkey in winners");
            }
        }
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
        if score == 0 || comment_count == 0 {
            return Err("winner must have strictly positive score and comment_count");
        }
        winners[idx] = pk;
    }

    Ok(DecodedJournalOnChain {
        epoch_yyyymmdd,
        pool_topic_hash,
        daily_vote_root,
        winner_count: count as u8,
        winners,
    })
}

fn tagged_struct(tag: &str, down: &[[u8; 32]], data: &[u8]) -> [u8; 32] {
    let tag_digest = sha256_slices(&[tag.as_bytes()]);
    let down_count = (down.len() as u16).to_le_bytes();
    let mut slices: Vec<&[u8]> = Vec::with_capacity(down.len() + 3);
    slices.push(&tag_digest);
    for child in down {
        slices.push(child);
    }
    if !data.is_empty() {
        slices.push(data);
    }
    slices.push(&down_count);
    sha256_slices(&slices)
}

pub fn risc0_receipt_claim_digest(image_id: &[u8; 32], journal_bytes: &[u8]) -> [u8; 32] {
    let pre = *image_id;
    let post = tagged_struct("risc0.SystemState", &[[0u8; 32]], &0u32.to_le_bytes());
    let j_digest = sha256_slices(&[journal_bytes]);
    let output = tagged_struct("risc0.Output", &[j_digest, [0u8; 32]], &[]);
    let input = [0u8; 32];
    let exit_data = [0u8; 8];
    tagged_struct("risc0.ReceiptClaim", &[input, pre, post, output], &exit_data)
}

pub fn split_digest_for_bn254(digest: &[u8; 32]) -> ([u8; 32], [u8; 32]) {
    let mut hi = [0u8; 32];
    let mut lo = [0u8; 32];
    let mut rev = *digest;
    rev.reverse();
    lo[16..32].copy_from_slice(&rev[0..16]);
    hi[16..32].copy_from_slice(&rev[16..32]);
    (hi, lo)
}

pub fn build_risc0_public_inputs(
    control_root: &[u8; 32],
    bn254_control_id: &[u8; 32],
    claim_digest: &[u8; 32],
) -> [[u8; 32]; 5] {
    let (a0, a1) = split_digest_for_bn254(control_root);
    let (c0, c1) = split_digest_for_bn254(claim_digest);
    let mut id_bn = *bn254_control_id;
    id_bn.reverse();
    [a0, a1, c0, c1, id_bn]
}

/// Negates an uncompressed BN254 G1 point `(x, y)` to `(x, p - y mod p)`.
fn negate_g1_point(point: &[u8; 64]) -> std::result::Result<[u8; 64], &'static str> {
    let mut out = *point;
    let y = &point[32..64];
    if y.iter().all(|&b| b == 0) {
        return Ok(out);
    }
    // Check y < p strictly (big-endian comparison)
    if *y >= BN254_FQ_MODULUS[..] {
        return Err("g1 y coordinate >= field modulus");
    }
    let mut borrow: u16 = 0;
    for i in (0..32).rev() {
        let p_byte = BN254_FQ_MODULUS[i] as u16;
        let y_byte = y[i] as u16 + borrow;
        if p_byte >= y_byte {
            out[32 + i] = (p_byte - y_byte) as u8;
            borrow = 0;
        } else {
            out[32 + i] = (p_byte + 256 - y_byte) as u8;
            borrow = 1;
        }
    }
    Ok(out)
}

/// Verifies a 260-byte RISC Zero BN254 Groth16 seal on Solana using native `alt_bn128` syscalls:
/// `e(-A, B) * e(alpha, beta) * e(vk_x, gamma) * e(C, delta) == 1`.
pub fn verify_risc0_groth16_seal(
    seal: &[u8; RISC0_GROTH16_SEAL_LEN],
    expected_selector: &[u8; 4],
    vk: &Groth16VerifyingKeyData,
    public_inputs: &[[u8; 32]; 5],
) -> std::result::Result<(), &'static str> {
    if &seal[0..4] != expected_selector {
        return Err("groth16 verifier selector mismatch");
    }
    let mut proof_a = [0u8; 64];
    let mut proof_b = [0u8; 128];
    let mut proof_c = [0u8; 64];
    proof_a.copy_from_slice(&seal[4..68]);
    proof_b.copy_from_slice(&seal[68..196]);
    proof_c.copy_from_slice(&seal[196..260]);

    // 1. Compute vk_x = IC[0] + sum_{i=0..5}(public_inputs[i] * IC[i + 1])
    let mut vk_x = vk.ic[0];
    for i in 0..5 {
        let mut mul_input = [0u8; 96];
        mul_input[0..64].copy_from_slice(&vk.ic[i + 1]);
        mul_input[64..96].copy_from_slice(&public_inputs[i]);
        let prod = alt_bn128_multiplication(&mul_input).map_err(|_| "alt_bn128 mul failed")?;
        if prod.len() != 64 {
            return Err("unexpected alt_bn128 mul output");
        }
        let mut add_input = [0u8; 128];
        add_input[0..64].copy_from_slice(&vk_x);
        add_input[64..128].copy_from_slice(&prod);
        let sum = alt_bn128_addition(&add_input).map_err(|_| "alt_bn128 add failed")?;
        if sum.len() != 64 {
            return Err("unexpected alt_bn128 add output");
        }
        vk_x.copy_from_slice(&sum);
    }

    // 2. Compute pairing check: e(-A, B) * e(alpha, beta) * e(vk_x, gamma) * e(C, delta) == 1
    let neg_a = negate_g1_point(&proof_a)?;
    let mut pairing_input = [0u8; 4 * 192];
    pairing_input[0..64].copy_from_slice(&neg_a);
    pairing_input[64..192].copy_from_slice(&proof_b);
    pairing_input[192..256].copy_from_slice(&vk.alpha_g1);
    pairing_input[256..384].copy_from_slice(&vk.beta_g2);
    pairing_input[384..448].copy_from_slice(&vk_x);
    pairing_input[448..576].copy_from_slice(&vk.gamma_g2);
    pairing_input[576..640].copy_from_slice(&proof_c);
    pairing_input[640..768].copy_from_slice(&vk.delta_g2);

    let pairing_res =
        alt_bn128_pairing(&pairing_input).map_err(|_| "alt_bn128 pairing failed")?;
    if pairing_res.len() != 32 || pairing_res[..31].iter().any(|&b| b != 0) || pairing_res[31] != 1 {
        return Err("groth16 pairing check failed");
    }
    Ok(())
}
