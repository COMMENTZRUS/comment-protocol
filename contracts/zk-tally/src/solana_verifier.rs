//! Solana-side RISC Zero Groth16 receipt parsing & claim-digest verification helpers.
//!
//! Matches RISC Zero's canonical `ReceiptClaim` digest and Groth16 seal layout
//! (`[4-byte verifier selector || 256-byte BN254 Groth16 proof]`), so the EXACT SAME
//! daily RISC Zero proof verified by `RiscZeroTallyVerifier.sol` on Ethereum can
//! also be verified on Solana via `alt_bn128` inside `usdc-prize-splitter` (Devnet first).

use crate::{
    journal::{decode_journal, journal_digest, DecodedJournal, JOURNAL_TOTAL_LEN},
    sha256_bytes,
};
use sha2::{Digest, Sha256};

/// RISC Zero Groth16 seal is 4-byte selector + 256-byte BN254 Groth16 proof (A, B, C).
pub const RISC0_GROTH16_SEAL_LEN: usize = 4 + 256;

/// BN254 scalar field order r = 21888242871839275222246405745257275088548364400416034343698204186575808495617
pub const BN254_FR_MODULUS: [u8; 32] = [
    0x30, 0x64, 0x4e, 0x72, 0xe1, 0x31, 0xa0, 0x29, 0xb8, 0x50, 0x45, 0xb6, 0x81, 0x81, 0x58, 0x5d,
    0x28, 0x33, 0xe8, 0x48, 0x79, 0xb9, 0x70, 0x91, 0x43, 0xe1, 0xf5, 0x93, 0xf0, 0x00, 0x00, 0x01,
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedRisc0Seal {
    pub selector: [u8; 4],
    pub proof_a: [u8; 64],
    pub proof_b: [u8; 128],
    pub proof_c: [u8; 64],
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Risc0SolanaVerifyError {
    InvalidSealLength,
    SelectorMismatch,
    InvalidJournal(&'static str),
    InvalidVerifierParams,
    InvalidPublicInputScalar,
    PoolTopicHashMismatch,
    StaleEpoch,
}

/// Splits a 32-byte digest into two 16-byte big-endian field limbs (`[u8; 32]` padded),
/// matching RISC Zero's `split_digest` convention for BN254 Groth16 public inputs.
pub fn split_digest_for_bn254(digest: &[u8; 32]) -> ([u8; 32], [u8; 32]) {
    let mut hi = [0u8; 32];
    let mut lo = [0u8; 32];
    // RISC Zero reverses byte order of digest into little-endian words before splitting
    let mut rev = *digest;
    rev.reverse();
    lo[16..32].copy_from_slice(&rev[0..16]);
    hi[16..32].copy_from_slice(&rev[16..32]);
    (hi, lo)
}

/// Computes RISC Zero's `tagged_struct(tag, down, data)` SHA-256 hash.
fn tagged_struct(tag: &str, down: &[[u8; 32]], data: &[u8]) -> [u8; 32] {
    let tag_digest = sha256_bytes(tag.as_bytes());
    let mut hasher = Sha256::new();
    hasher.update(tag_digest);
    for child in down {
        hasher.update(child);
    }
    hasher.update(data);
    let down_count = (down.len() as u16).to_le_bytes();
    hasher.update(down_count);
    let out = hasher.finalize();
    let mut arr = [0u8; 32];
    arr.copy_from_slice(&out);
    arr
}

/// Computes RISC Zero's `Output` digest for `(journal_digest, assumptions_digest = zero)`.
pub fn risc0_output_digest(journal_digest_bytes: &[u8; 32]) -> [u8; 32] {
    let zero = [0u8; 32];
    tagged_struct("risc0.Output", &[*journal_digest_bytes, zero], &[])
}

/// Computes RISC Zero's `SystemState` digest for a halted guest (`pc = 0`, `merkle_root = image_id`).
pub fn risc0_system_state_digest(merkle_root: &[u8; 32], pc: u32) -> [u8; 32] {
    tagged_struct("risc0.SystemState", &[*merkle_root], &pc.to_le_bytes())
}

/// Computes the canonical RISC Zero `ReceiptClaim` digest for an ok-exited guest
/// (`exit_code = (Halted, 0)`, `input = 0`, `post = SystemState(0, 0)`).
///
/// NOTE: In RISC Zero (`ReceiptClaimLib.ok` in `IRiscZeroVerifier.sol`), `image_id`
/// IS ALREADY the `pre` `SystemState` digest — never double-hash `image_id`!
pub fn risc0_receipt_claim_digest(image_id: &[u8; 32], journal_bytes: &[u8]) -> [u8; 32] {
    let pre = *image_id;
    let post = risc0_system_state_digest(&[0u8; 32], 0);
    let j_digest = journal_digest(journal_bytes);
    let output = risc0_output_digest(&j_digest);
    let input = [0u8; 32];
    // (sys_exit = 0 [Halted], user_exit = 0) encoded as two little-endian u32s
    let exit_data = [0u8; 8];
    tagged_struct("risc0.ReceiptClaim", &[input, pre, post, output], &exit_data)
}

/// Parses a 260-byte RISC Zero Groth16 seal and validates its 4-byte verifier selector.
pub fn parse_risc0_groth16_seal(
    seal: &[u8],
    expected_selector: &[u8; 4],
) -> Result<ParsedRisc0Seal, Risc0SolanaVerifyError> {
    if seal.len() != RISC0_GROTH16_SEAL_LEN {
        return Err(Risc0SolanaVerifyError::InvalidSealLength);
    }
    let mut selector = [0u8; 4];
    selector.copy_from_slice(&seal[0..4]);
    if &selector != expected_selector {
        return Err(Risc0SolanaVerifyError::SelectorMismatch);
    }
    let mut proof_a = [0u8; 64];
    let mut proof_b = [0u8; 128];
    let mut proof_c = [0u8; 64];
    proof_a.copy_from_slice(&seal[4..68]);
    proof_b.copy_from_slice(&seal[68..196]);
    proof_c.copy_from_slice(&seal[196..260]);
    Ok(ParsedRisc0Seal {
        selector,
        proof_a,
        proof_b,
        proof_c,
    })
}

/// Prepares the 5 BN254 Groth16 public inputs + validates journal framing, pool hash,
/// and monotonic epoch for `usdc-prize-splitter::sync_shares_with_risc0_proof`.
pub fn prepare_solana_risc0_verification(
    seal: &[u8],
    journal: &[u8],
    expected_selector: &[u8; 4],
    control_root: &[u8; 32],
    bn254_control_id: &[u8; 32],
    image_id: &[u8; 32],
    expected_pool_topic_hash: &[u8; 32],
    last_proven_epoch: u32,
) -> Result<(ParsedRisc0Seal, [[u8; 32]; 5], DecodedJournal), Risc0SolanaVerifyError> {
    if *control_root == [0u8; 32] || *bn254_control_id == [0u8; 32] || *image_id == [0u8; 32] {
        return Err(Risc0SolanaVerifyError::InvalidVerifierParams);
    }
    if journal.len() != JOURNAL_TOTAL_LEN {
        return Err(Risc0SolanaVerifyError::InvalidJournal("invalid journal length"));
    }
    let parsed_seal = parse_risc0_groth16_seal(seal, expected_selector)?;
    let decoded = decode_journal(journal).map_err(Risc0SolanaVerifyError::InvalidJournal)?;

    if &decoded.pool_topic_hash != expected_pool_topic_hash {
        return Err(Risc0SolanaVerifyError::PoolTopicHashMismatch);
    }
    if decoded.epoch_yyyymmdd <= last_proven_epoch {
        return Err(Risc0SolanaVerifyError::StaleEpoch);
    }

    let claim_digest = risc0_receipt_claim_digest(image_id, journal);
    let (a0, a1) = split_digest_for_bn254(control_root);
    let (c0, c1) = split_digest_for_bn254(&claim_digest);
    let mut id_bn = *bn254_control_id;
    id_bn.reverse();

    let public_inputs = [a0, a1, c0, c1, id_bn];
    for inp in &public_inputs {
        if *inp >= BN254_FR_MODULUS {
            return Err(Risc0SolanaVerifyError::InvalidPublicInputScalar);
        }
    }

    Ok((parsed_seal, public_inputs, decoded))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{journal::encode_journal, RankedWinner, TallyPublicValues};

    #[test]
    fn prepares_valid_solana_risc0_inputs_and_rejects_stale_epoch() {
        let pv = TallyPublicValues {
            epoch_date: "2026-12-14".to_string(),
            pool_topic_hash: [0x11u8; 32],
            daily_vote_root: [0x22u8; 32],
            winners: vec![RankedWinner {
                rank: 1,
                wallet: "11111111111111111111111111111111".to_string(),
                wallet_bytes: [0x33u8; 32],
                evm_address: [0x44u8; 20],
                score: 42,
                comment_count: 3,
            }],
        };
        let journal = encode_journal(&pv).expect("encode journal");
        let selector = [0xDE, 0xAD, 0xBE, 0xEF];
        let mut seal = vec![0u8; RISC0_GROTH16_SEAL_LEN];
        seal[0..4].copy_from_slice(&selector);

        let (parsed, pub_inputs, decoded) = prepare_solana_risc0_verification(
            &seal,
            &journal,
            &selector,
            &[0x01u8; 32],
            &[0x02u8; 32],
            &[0x03u8; 32],
            &[0x11u8; 32],
            20261213,
        )
        .expect("valid preparation");
        assert_eq!(parsed.selector, selector);
        assert_eq!(pub_inputs.len(), 5);
        assert_eq!(decoded.winners[0].score, 42);

        // Replaying the same epoch must fail with StaleEpoch
        let err = prepare_solana_risc0_verification(
            &seal,
            &journal,
            &selector,
            &[0x01u8; 32],
            &[0x02u8; 32],
            &[0x03u8; 32],
            &[0x11u8; 32],
            20261214,
        )
        .unwrap_err();
        assert_eq!(err, Risc0SolanaVerifyError::StaleEpoch);

        // Zero bn254_control_id must be rejected
        assert_eq!(
            prepare_solana_risc0_verification(
                &seal,
                &journal,
                &selector,
                &[0x01u8; 32],
                &[0u8; 32],
                &[0x03u8; 32],
                &[0x11u8; 32],
                20261213,
            )
            .unwrap_err(),
            Risc0SolanaVerifyError::InvalidVerifierParams
        );

        // Reversed bn254_control_id >= BN254_FR_MODULUS must be rejected
        let mut bad_bn254_id = BN254_FR_MODULUS;
        bad_bn254_id.reverse();
        assert_eq!(
            prepare_solana_risc0_verification(
                &seal,
                &journal,
                &selector,
                &[0x01u8; 32],
                &bad_bn254_id,
                &[0x03u8; 32],
                &[0x11u8; 32],
                20261213,
            )
            .unwrap_err(),
            Risc0SolanaVerifyError::InvalidPublicInputScalar
        );
    }
}
