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
/// Maximum bytes per `write_journal_chunk` transaction so every tx stays safely below Solana's 1,232-byte MTU.
pub const MAX_JOURNAL_CHUNK_LEN: usize = 800;

/// BN254 base field prime p = 21888242871839275222246405745257275088696311157297823662689037894645226208583
pub const BN254_FQ_MODULUS: [u8; 32] = [
    0x30, 0x64, 0x4e, 0x72, 0xe1, 0x31, 0xa0, 0x29, 0xb8, 0x50, 0x45, 0xb6, 0x81, 0x81, 0x58, 0x5d,
    0x97, 0x81, 0x6a, 0x91, 0x68, 0x71, 0xca, 0x8d, 0x3c, 0x20, 0x8c, 0x16, 0xd8, 0x7c, 0xfd, 0x47,
];

/// BN254 scalar field order r = 21888242871839275222246405745257275088548364400416034343698204186575808495617
pub const BN254_FR_MODULUS: [u8; 32] = [
    0x30, 0x64, 0x4e, 0x72, 0xe1, 0x31, 0xa0, 0x29, 0xb8, 0x50, 0x45, 0xb6, 0x81, 0x81, 0x58, 0x5d,
    0x28, 0x33, 0xe8, 0x48, 0x79, 0xb9, 0x70, 0x91, 0x43, 0xe1, 0xf5, 0x93, 0xf0, 0x00, 0x00, 0x01,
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

/// Converts a validated Gregorian `YYYYMMDD` (year in `2024..=2100`) to days since 1970-01-01
/// using Howard Hinnant's civil-to-days formula (exact parity with `RiscZeroTallyVerifier.sol`).
pub fn epoch_to_unix_day(epoch: u32) -> std::result::Result<i64, &'static str> {
    if !is_valid_epoch_yyyymmdd(epoch) {
        return Err("invalid Gregorian epoch_yyyymmdd");
    }
    let year = (epoch / 10_000) as i64;
    let month = ((epoch / 100) % 100) as i64;
    let day = (epoch % 100) as i64;
    let y = if month <= 2 { year - 1 } else { year };
    let era = y / 400;
    let yoe = y - era * 400;
    let mp = if month > 2 { month - 3 } else { month + 9 };
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    Ok(era * 146_097 + doe - 719_468)
}

/// Validates that a BN254 G1 point has coordinates strictly below `BN254_FQ_MODULUS`
/// and that `y == 0` is only permitted for the point at infinity `(0, 0)`.
fn validate_g1_point_bounds(point: &[u8; 64]) -> std::result::Result<(), &'static str> {
    let x = &point[0..32];
    let y = &point[32..64];
    if *x >= BN254_FQ_MODULUS[..] {
        return Err("g1 x coordinate >= field modulus");
    }
    if *y >= BN254_FQ_MODULUS[..] {
        return Err("g1 y coordinate >= field modulus");
    }
    if y.iter().all(|&b| b == 0) && x.iter().any(|&b| b != 0) {
        return Err("invalid g1 point: y == 0 with non-zero x");
    }
    Ok(())
}

/// Validates that a `Groth16VerifyingKeyData` has no all-zero critical pairing elements
/// (`alpha_g1`, `beta_g2`, `gamma_g2`, `delta_g2`, `ic[0]`) and all G1 coordinates are in Fq.
pub fn validate_verifying_key(vk: &Groth16VerifyingKeyData) -> std::result::Result<(), &'static str> {
    if vk.alpha_g1 == [0u8; 64] {
        return Err("verifying key alpha_g1 cannot be all-zero");
    }
    if vk.beta_g2 == [0u8; 128] {
        return Err("verifying key beta_g2 cannot be all-zero");
    }
    if vk.gamma_g2 == [0u8; 128] {
        return Err("verifying key gamma_g2 cannot be all-zero");
    }
    if vk.delta_g2 == [0u8; 128] {
        return Err("verifying key delta_g2 cannot be all-zero");
    }
    if vk.ic[0] == [0u8; 64] {
        return Err("verifying key ic[0] cannot be all-zero");
    }
    validate_g1_point_bounds(&vk.alpha_g1)?;
    for pt in &vk.ic {
        validate_g1_point_bounds(pt)?;
    }
    Ok(())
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
    let mut seen_evm = [[0u8; 20]; MAX_TOP_WINNERS];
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
        let mut evm_addr = [0u8; 20];
        evm_addr.copy_from_slice(&bytes[off + 32..off + 52]);
        if evm_addr != [0u8; 20] {
            for prev_evm in &seen_evm[..idx] {
                if *prev_evm == evm_addr {
                    return Err("duplicate evm address in winners");
                }
            }
        }
        seen_evm[idx] = evm_addr;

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
/// Enforces `x < BN254_FQ_MODULUS`, `y < BN254_FQ_MODULUS`, and requires `x == 0` whenever `y == 0`
/// (point at infinity).
pub fn negate_g1_point(point: &[u8; 64]) -> std::result::Result<[u8; 64], &'static str> {
    validate_g1_point_bounds(point)?;
    let mut out = *point;
    let y = &point[32..64];
    if y.iter().all(|&b| b == 0) {
        return Ok(out);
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
    validate_verifying_key(vk)?;
    for input in public_inputs {
        if *input >= BN254_FR_MODULUS {
            return Err("groth16 public input >= bn254 scalar field modulus");
        }
    }

    let mut proof_a = [0u8; 64];
    let mut proof_b = [0u8; 128];
    let mut proof_c = [0u8; 64];
    proof_a.copy_from_slice(&seal[4..68]);
    proof_b.copy_from_slice(&seal[68..196]);
    proof_c.copy_from_slice(&seal[196..260]);
    validate_g1_point_bounds(&proof_c)?;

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

#[cfg(test)]
mod tests {
    use super::*;

    fn g1_gen() -> [u8; 64] {
        // BN254 G1 generator (1, 2)
        let mut pt = [0u8; 64];
        pt[31] = 1;
        pt[63] = 2;
        pt
    }

    fn sample_valid_vk() -> Groth16VerifyingKeyData {
        let g1 = g1_gen();
        let mut g2 = [0u8; 128];
        g2[31] = 1;
        Groth16VerifyingKeyData {
            alpha_g1: g1,
            beta_g2: g2,
            gamma_g2: g2,
            delta_g2: g2,
            ic: [g1; 6],
        }
    }

    #[test]
    fn epoch_to_unix_day_matches_gregorian_calendar() {
        assert_eq!(epoch_to_unix_day(20240101).unwrap(), 19_723);
        assert_eq!(epoch_to_unix_day(20240229).unwrap(), 19_782);
        assert_eq!(epoch_to_unix_day(20261221).unwrap(), 20_808);
        assert!(epoch_to_unix_day(20250229).is_err());
        assert!(epoch_to_unix_day(20231231).is_err());
        assert!(epoch_to_unix_day(21010101).is_err());
    }

    #[test]
    fn negate_g1_point_enforces_fq_bounds_and_infinity() {
        // Point at infinity (0, 0) is valid and negates to (0, 0)
        assert_eq!(negate_g1_point(&[0u8; 64]).unwrap(), [0u8; 64]);

        // y == 0 with non-zero x MUST be rejected
        let mut bad_zero_y = [0u8; 64];
        bad_zero_y[31] = 5;
        assert!(negate_g1_point(&bad_zero_y).is_err());

        // x >= BN254_FQ_MODULUS MUST be rejected
        let mut bad_x = g1_gen();
        bad_x[0..32].copy_from_slice(&BN254_FQ_MODULUS);
        assert!(negate_g1_point(&bad_x).is_err());

        // y >= BN254_FQ_MODULUS MUST be rejected
        let mut bad_y = g1_gen();
        bad_y[32..64].copy_from_slice(&BN254_FQ_MODULUS);
        assert!(negate_g1_point(&bad_y).is_err());

        // Double negation of valid point (1, 2) restores (1, 2)
        let g = g1_gen();
        let neg = negate_g1_point(&g).unwrap();
        assert_ne!(neg, g);
        assert_eq!(negate_g1_point(&neg).unwrap(), g);
    }

    #[test]
    fn validate_verifying_key_rejects_zero_elements() {
        let valid = sample_valid_vk();
        assert!(validate_verifying_key(&valid).is_ok());

        let mut z = valid;
        z.alpha_g1 = [0u8; 64];
        assert!(validate_verifying_key(&z).is_err());

        let mut z = valid;
        z.beta_g2 = [0u8; 128];
        assert!(validate_verifying_key(&z).is_err());

        let mut z = valid;
        z.gamma_g2 = [0u8; 128];
        assert!(validate_verifying_key(&z).is_err());

        let mut z = valid;
        z.delta_g2 = [0u8; 128];
        assert!(validate_verifying_key(&z).is_err());

        let mut z = valid;
        z.ic[0] = [0u8; 64];
        assert!(validate_verifying_key(&z).is_err());
    }

    #[test]
    fn verify_risc0_groth16_seal_rejects_public_input_ge_fr_modulus_and_zero_vk() {
        let selector = [0xDE, 0xAD, 0xBE, 0xEF];
        let mut seal = [0u8; RISC0_GROTH16_SEAL_LEN];
        seal[0..4].copy_from_slice(&selector);

        // Scalar >= BN254_FR_MODULUS must fail before alt_bn128 syscall
        let vk = sample_valid_vk();
        let mut inputs = [[0u8; 32]; 5];
        inputs[4] = BN254_FR_MODULUS;
        let err = verify_risc0_groth16_seal(&seal, &selector, &vk, &inputs).unwrap_err();
        assert_eq!(err, "groth16 public input >= bn254 scalar field modulus");

        // All-zero VK must fail even with zero inputs/seal
        let zero_vk = Groth16VerifyingKeyData {
            alpha_g1: [0u8; 64],
            beta_g2: [0u8; 128],
            gamma_g2: [0u8; 128],
            delta_g2: [0u8; 128],
            ic: [[0u8; 64]; 6],
        };
        let zero_inputs = [[0u8; 32]; 5];
        assert!(verify_risc0_groth16_seal(&seal, &selector, &zero_vk, &zero_inputs).is_err());
    }

    #[test]
    fn decode_journal_strict_rejects_duplicate_nonzero_evm_address() {
        let mut buf = [0u8; JOURNAL_TOTAL_LEN];
        buf[0..4].copy_from_slice(&20261221u32.to_be_bytes());
        buf[4..36].copy_from_slice(&[0x11u8; 32]);
        buf[36..68].copy_from_slice(&[0x22u8; 32]);
        buf[68] = 2;

        // Winner 0
        let off0 = JOURNAL_HEADER_LEN;
        buf[off0..off0 + 32].copy_from_slice(Pubkey::new_unique().as_ref());
        buf[off0 + 32..off0 + 52].copy_from_slice(&[0xAAu8; 20]);
        buf[off0 + 52..off0 + 60].copy_from_slice(&10u64.to_be_bytes());
        buf[off0 + 60..off0 + 64].copy_from_slice(&1u32.to_be_bytes());

        // Winner 1 with distinct Solana pubkey but DUPLICATE non-zero EVM address
        let off1 = JOURNAL_HEADER_LEN + WINNER_SLOT_LEN;
        buf[off1..off1 + 32].copy_from_slice(Pubkey::new_unique().as_ref());
        buf[off1 + 32..off1 + 52].copy_from_slice(&[0xAAu8; 20]);
        buf[off1 + 52..off1 + 60].copy_from_slice(&5u64.to_be_bytes());
        buf[off1 + 60..off1 + 64].copy_from_slice(&1u32.to_be_bytes());

        assert_eq!(
            decode_journal_strict(&buf).unwrap_err(),
            "duplicate evm address in winners"
        );

        // Multiple winners with zero EVM address (unbound) MUST be allowed
        buf[off0 + 32..off0 + 52].copy_from_slice(&[0u8; 20]);
        buf[off1 + 32..off1 + 52].copy_from_slice(&[0u8; 20]);
        assert!(decode_journal_strict(&buf).is_ok());
    }
}
