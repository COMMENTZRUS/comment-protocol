//! Canonical 77-byte `REPUTATION_LEAF_V1` decoder/encoder, RFC-6962 SHA-256 Merkle inclusion
//! verifier, Proof-of-Humanity consistency check, and deterministic share-weight calculator
//! for `usdc-prize-splitter` (Option 1: On-Chain Reputation Snapshot Settlement).
//!
//! Byte layout matches TypeScript `reputation-leaf.ts` and `comment-protocol` byte-for-byte.

use anchor_lang::prelude::*;
use anchor_lang::solana_program::hash::hashv;

use crate::risc0_groth16::is_valid_epoch_yyyymmdd;
use crate::PrizeSplitterError;

pub const REPUTATION_LEAF_V1_VERSION: u8 = 1;
pub const REPUTATION_LEAF_V1_LEN: usize = 77;

pub const FLAG_HUMANITY_VERIFIED: u8 = 0x01;
pub const FLAG_GITCOIN_VERIFIED: u8 = 0x02;
pub const FLAG_OG69_VERIFIED: u8 = 0x04;
pub const FLAG_POH_ELIGIBLE: u8 = 0x08;
pub const KNOWN_REPUTATION_FLAGS_MASK: u8 =
    FLAG_HUMANITY_VERIFIED | FLAG_GITCOIN_VERIFIED | FLAG_OG69_VERIFIED | FLAG_POH_ELIGIBLE;

pub const POH_COMMENT_THRESHOLD: u32 = 100;
pub const MAX_SNAPSHOT_MERKLE_DEPTH: usize = 32;
pub const MAX_SNAPSHOT_SHARE_WEIGHT: u64 = 10_000;

pub const WEIGHTING_MODE_EQUAL: u8 = 0;
pub const WEIGHTING_MODE_REPUTATION: u8 = 1;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DecodedReputationLeafV1 {
    pub version: u8,
    pub epoch_yyyymmdd: u32,
    pub wallet: [u8; 32],
    pub karma: i64,
    pub reputation_micro_usdc: u64,
    pub comment_count: u32,
    pub upvotes_received: u32,
    pub downvotes_received: u32,
    pub streak_days: u32,
    pub flags: u8,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug, PartialEq, Eq)]
pub struct SnapshotWinnerProof {
    pub leaf_bytes: [u8; 77],
    pub leaf_index: u32,
    pub merkle_proof: Vec<[u8; 32]>,
}

/// Evaluates the canonical 100-comment Proof-of-Humanity eligibility rule:
/// commenters with fewer than 100 comments are eligible without PoH; once they reach
/// 100+ comments they must carry either Humanity Protocol or Gitcoin Passport verification.
pub fn is_poh_eligible(comment_count: u32, flags: u8) -> bool {
    comment_count < POH_COMMENT_THRESHOLD
        || (flags & (FLAG_HUMANITY_VERIFIED | FLAG_GITCOIN_VERIFIED)) != 0
}

/// Strictly decodes and validates the canonical 77-byte little-endian `REPUTATION_LEAF_V1`.
///
/// Layout:
/// - `[0]`      (`u8`):      `version = 1`
/// - `[1..5]`   (`u32 LE`):  `epoch_yyyymmdd` (validated Gregorian date)
/// - `[5..37]`  (`[u8; 32]`): `wallet` (non-zero Solana Pubkey bytes)
/// - `[37..45]` (`i64 LE`):  `karma`
/// - `[45..53]` (`u64 LE`):  `reputation_micro_usdc`
/// - `[53..57]` (`u32 LE`):  `comment_count`
/// - `[57..61]` (`u32 LE`):  `upvotes_received`
/// - `[61..65]` (`u32 LE`):  `downvotes_received`
/// - `[65..69]` (`u32 LE`):  `streak_days`
/// - `[69]`     (`u8`):      `flags` bitmask (`0x01 | 0x02 | 0x04 | 0x08`)
/// - `[70..77]` (`[u8; 7]`): `reserved` (MUST be all `0`)
pub fn decode_reputation_leaf_v1(
    bytes: &[u8; REPUTATION_LEAF_V1_LEN],
) -> Result<DecodedReputationLeafV1> {
    let version = bytes[0];
    require!(
        version == REPUTATION_LEAF_V1_VERSION,
        PrizeSplitterError::InvalidReputationLeaf
    );

    let epoch_yyyymmdd = u32::from_le_bytes([bytes[1], bytes[2], bytes[3], bytes[4]]);
    require!(
        is_valid_epoch_yyyymmdd(epoch_yyyymmdd),
        PrizeSplitterError::InvalidReputationLeaf
    );

    let mut wallet = [0u8; 32];
    wallet.copy_from_slice(&bytes[5..37]);
    require!(
        wallet != [0u8; 32],
        PrizeSplitterError::InvalidReputationLeaf
    );

    let karma = i64::from_le_bytes([
        bytes[37], bytes[38], bytes[39], bytes[40], bytes[41], bytes[42], bytes[43], bytes[44],
    ]);
    let reputation_micro_usdc = u64::from_le_bytes([
        bytes[45], bytes[46], bytes[47], bytes[48], bytes[49], bytes[50], bytes[51], bytes[52],
    ]);
    let comment_count = u32::from_le_bytes([bytes[53], bytes[54], bytes[55], bytes[56]]);
    let upvotes_received = u32::from_le_bytes([bytes[57], bytes[58], bytes[59], bytes[60]]);
    let downvotes_received = u32::from_le_bytes([bytes[61], bytes[62], bytes[63], bytes[64]]);
    let streak_days = u32::from_le_bytes([bytes[65], bytes[66], bytes[67], bytes[68]]);
    let flags = bytes[69];

    // Reject unknown flag bits.
    require!(
        (flags & !KNOWN_REPUTATION_FLAGS_MASK) == 0,
        PrizeSplitterError::InvalidReputationLeaf
    );

    // Enforce on-chain PoH consistency between comment_count, PoH provider bits, and FLAG_POH_ELIGIBLE.
    let expected_eligible = is_poh_eligible(comment_count, flags);
    let flag_eligible = (flags & FLAG_POH_ELIGIBLE) != 0;
    require!(
        flag_eligible == expected_eligible,
        PrizeSplitterError::InvalidReputationLeaf
    );

    // Reserved trailing bytes [70..77] MUST be all zeros.
    require!(
        bytes[70..77] == [0u8; 7],
        PrizeSplitterError::InvalidReputationLeaf
    );

    Ok(DecodedReputationLeafV1 {
        version,
        epoch_yyyymmdd,
        wallet,
        karma,
        reputation_micro_usdc,
        comment_count,
        upvotes_received,
        downvotes_received,
        streak_days,
        flags,
    })
}

/// Encodes a `DecodedReputationLeafV1` into the canonical 77-byte little-endian binary format.
pub fn encode_reputation_leaf_v1(leaf: &DecodedReputationLeafV1) -> [u8; REPUTATION_LEAF_V1_LEN] {
    let mut out = [0u8; REPUTATION_LEAF_V1_LEN];
    out[0] = leaf.version;
    out[1..5].copy_from_slice(&leaf.epoch_yyyymmdd.to_le_bytes());
    out[5..37].copy_from_slice(&leaf.wallet);
    out[37..45].copy_from_slice(&leaf.karma.to_le_bytes());
    out[45..53].copy_from_slice(&leaf.reputation_micro_usdc.to_le_bytes());
    out[53..57].copy_from_slice(&leaf.comment_count.to_le_bytes());
    out[57..61].copy_from_slice(&leaf.upvotes_received.to_le_bytes());
    out[61..65].copy_from_slice(&leaf.downvotes_received.to_le_bytes());
    out[65..69].copy_from_slice(&leaf.streak_days.to_le_bytes());
    out[69] = leaf.flags;
    // out[70..77] remains all zeros.
    out
}

/// RFC-6962 domain-separated leaf hash: `SHA-256(0x00 || leaf_bytes)`.
pub fn reputation_leaf_hash(leaf_bytes: &[u8; REPUTATION_LEAF_V1_LEN]) -> [u8; 32] {
    hashv(&[&[0x00u8], leaf_bytes]).to_bytes()
}

/// RFC-6962 domain-separated internal node hash: `SHA-256(0x01 || left || right)`.
pub fn rfc6962_node_hash(left: &[u8; 32], right: &[u8; 32]) -> [u8; 32] {
    hashv(&[&[0x01u8], left, right]).to_bytes()
}

/// Computes the exact Merkle proof depth for a duplicating RFC-6962 binary tree with `leaf_count`
/// leaves (`depth(1) = 0`, `depth(n) = ceil(log2(n))`). Returns `None` for `leaf_count == 0`.
pub fn expected_merkle_depth(leaf_count: u32) -> Option<usize> {
    if leaf_count == 0 {
        return None;
    }
    let mut depth = 0usize;
    let mut width = leaf_count as u64;
    while width > 1 {
        width = (width + 1) / 2;
        depth += 1;
    }
    Some(depth)
}

/// Verifies an RFC-6962 SHA-256 Merkle inclusion proof in constant time, enforcing exact
/// tree depth `expected_merkle_depth(leaf_count)` and `leaf_index < leaf_count`.
pub fn verify_rfc6962_merkle_proof(
    leaf_hash: [u8; 32],
    leaf_index: u32,
    leaf_count: u32,
    proof: &[[u8; 32]],
    expected_root: [u8; 32],
) -> bool {
    let Some(expected_depth) = expected_merkle_depth(leaf_count) else {
        return false;
    };
    if leaf_index >= leaf_count
        || proof.len() != expected_depth
        || proof.len() > MAX_SNAPSHOT_MERKLE_DEPTH
    {
        return false;
    }
    let mut acc = leaf_hash;
    let mut idx = leaf_index;
    for sibling in proof {
        acc = if (idx & 1) == 0 {
            rfc6962_node_hash(&acc, sibling)
        } else {
            rfc6962_node_hash(sibling, &acc)
        };
        idx >>= 1;
    }
    if idx != 0 {
        return false;
    }
    let mut diff: u8 = 0;
    for i in 0..32 {
        diff |= acc[i] ^ expected_root[i];
    }
    diff == 0
}

/// Deterministically computes an on-chain splitter share weight directly from a verified leaf:
/// - `weighting_mode == 0` (Top-30 Equal): `1`
/// - `weighting_mode == 1` (On-Chain Reputation Weighted):
///   `min(MAX_SNAPSHOT_SHARE_WEIGHT, 1 + max(0, karma) / 10 + reputation_micro_usdc / 1_000_000)`
pub fn compute_snapshot_share_weight(
    leaf: &DecodedReputationLeafV1,
    weighting_mode: u8,
) -> Result<u64> {
    match weighting_mode {
        WEIGHTING_MODE_EQUAL => Ok(1),
        WEIGHTING_MODE_REPUTATION => {
            let karma_bonus = if leaf.karma > 0 {
                (leaf.karma as u64) / 10
            } else {
                0
            };
            let usdc_bonus = leaf.reputation_micro_usdc / 1_000_000;
            Ok(1u64
                .saturating_add(karma_bonus)
                .saturating_add(usdc_bonus)
                .min(MAX_SNAPSHOT_SHARE_WEIGHT))
        }
        _ => Err(error!(PrizeSplitterError::InvalidWeightingMode)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_leaf(wallet_byte: u8, comment_count: u32, flags: u8) -> DecodedReputationLeafV1 {
        DecodedReputationLeafV1 {
            version: REPUTATION_LEAF_V1_VERSION,
            epoch_yyyymmdd: 20261226,
            wallet: [wallet_byte; 32],
            karma: 420,
            reputation_micro_usdc: 25_500_000, // $25.50
            comment_count,
            upvotes_received: 88,
            downvotes_received: 3,
            streak_days: 14,
            flags,
        }
    }

    /// Reference RFC-6962 Merkle tree builder matching `@ftdp/da-anchor` (duplicates odd trailing node).
    fn build_test_tree(leaf_hashes: &[[u8; 32]]) -> ([u8; 32], Vec<Vec<[u8; 32]>>) {
        assert!(!leaf_hashes.is_empty());
        let mut layers: Vec<Vec<[u8; 32]>> = vec![leaf_hashes.to_vec()];
        while layers.last().unwrap().len() > 1 {
            let prev = layers.last().unwrap();
            let mut next = Vec::with_capacity((prev.len() + 1) / 2);
            let mut i = 0;
            while i < prev.len() {
                let left = &prev[i];
                let right = if i + 1 < prev.len() {
                    &prev[i + 1]
                } else {
                    &prev[i]
                };
                next.push(rfc6962_node_hash(left, right));
                i += 2;
            }
            layers.push(next);
        }
        let root = layers.last().unwrap()[0];
        (root, layers)
    }

    fn extract_test_proof(layers: &[Vec<[u8; 32]>], leaf_index: usize) -> Vec<[u8; 32]> {
        let mut proof = Vec::new();
        let mut idx = leaf_index;
        for layer in &layers[..layers.len() - 1] {
            let sibling_idx = if idx % 2 == 0 { idx + 1 } else { idx - 1 };
            let sibling = if sibling_idx < layer.len() {
                layer[sibling_idx]
            } else {
                layer[idx]
            };
            proof.push(sibling);
            idx /= 2;
        }
        proof
    }

    #[test]
    fn leaf_v1_encode_decode_round_trip_and_exact_byte_offsets() {
        let leaf = DecodedReputationLeafV1 {
            version: REPUTATION_LEAF_V1_VERSION,
            epoch_yyyymmdd: 20261226,
            wallet: [0xAB; 32],
            karma: -12345,
            reputation_micro_usdc: 100_000_500_000, // $100,000.50 (e.g. OG69 boost)
            comment_count: 150,
            upvotes_received: 999,
            downvotes_received: 12,
            streak_days: 30,
            flags: FLAG_HUMANITY_VERIFIED | FLAG_OG69_VERIFIED | FLAG_POH_ELIGIBLE,
        };
        let encoded = encode_reputation_leaf_v1(&leaf);
        assert_eq!(encoded.len(), 77);
        assert_eq!(encoded[0], 1);
        assert_eq!(&encoded[1..5], &20261226u32.to_le_bytes());
        assert_eq!(&encoded[5..37], &[0xAB; 32]);
        assert_eq!(&encoded[37..45], &(-12345i64).to_le_bytes());
        assert_eq!(&encoded[45..53], &100_000_500_000u64.to_le_bytes());
        assert_eq!(&encoded[53..57], &150u32.to_le_bytes());
        assert_eq!(&encoded[57..61], &999u32.to_le_bytes());
        assert_eq!(&encoded[61..65], &12u32.to_le_bytes());
        assert_eq!(&encoded[65..69], &30u32.to_le_bytes());
        assert_eq!(
            encoded[69],
            FLAG_HUMANITY_VERIFIED | FLAG_OG69_VERIFIED | FLAG_POH_ELIGIBLE
        );
        assert_eq!(&encoded[70..77], &[0u8; 7]);

        let decoded = decode_reputation_leaf_v1(&encoded).expect("valid leaf");
        assert_eq!(decoded, leaf);
    }

    #[test]
    fn leaf_v1_rejects_bad_version_date_wallet_flags_poh_and_reserved() {
        let base = encode_reputation_leaf_v1(&sample_leaf(0x11, 50, FLAG_POH_ELIGIBLE));
        assert!(decode_reputation_leaf_v1(&base).is_ok());

        // Bad version
        let mut bad_ver = base;
        bad_ver[0] = 2;
        assert_eq!(
            decode_reputation_leaf_v1(&bad_ver).unwrap_err(),
            error!(PrizeSplitterError::InvalidReputationLeaf)
        );

        // Invalid Gregorian date (Feb 29 on non-leap year 2025)
        let mut bad_date = base;
        bad_date[1..5].copy_from_slice(&20250229u32.to_le_bytes());
        assert_eq!(
            decode_reputation_leaf_v1(&bad_date).unwrap_err(),
            error!(PrizeSplitterError::InvalidReputationLeaf)
        );

        // Zero wallet
        let mut zero_wallet = base;
        zero_wallet[5..37].copy_from_slice(&[0u8; 32]);
        assert_eq!(
            decode_reputation_leaf_v1(&zero_wallet).unwrap_err(),
            error!(PrizeSplitterError::InvalidReputationLeaf)
        );

        // Unknown flag bit (0x10)
        let mut bad_flag = base;
        bad_flag[69] |= 0x10;
        assert_eq!(
            decode_reputation_leaf_v1(&bad_flag).unwrap_err(),
            error!(PrizeSplitterError::InvalidReputationLeaf)
        );

        // PoH mismatch: comment_count = 50 (< 100) MUST have FLAG_POH_ELIGIBLE set
        let missing_poh = encode_reputation_leaf_v1(&sample_leaf(0x11, 50, 0));
        assert_eq!(
            decode_reputation_leaf_v1(&missing_poh).unwrap_err(),
            error!(PrizeSplitterError::InvalidReputationLeaf)
        );

        // PoH mismatch: comment_count = 100 (>= 100) without Humanity/Gitcoin CANNOT claim FLAG_POH_ELIGIBLE
        let forged_poh = encode_reputation_leaf_v1(&sample_leaf(0x11, 100, FLAG_POH_ELIGIBLE));
        assert_eq!(
            decode_reputation_leaf_v1(&forged_poh).unwrap_err(),
            error!(PrizeSplitterError::InvalidReputationLeaf)
        );

        // Valid unverified >= 100 comments (FLAG_POH_ELIGIBLE == 0) decodes cleanly
        let unverified_100 = encode_reputation_leaf_v1(&sample_leaf(0x11, 100, 0));
        assert!(decode_reputation_leaf_v1(&unverified_100).is_ok());

        // Valid Gitcoin-verified >= 100 comments with FLAG_POH_ELIGIBLE decodes cleanly
        let gitcoin_100 = encode_reputation_leaf_v1(&sample_leaf(
            0x11,
            100,
            FLAG_GITCOIN_VERIFIED | FLAG_POH_ELIGIBLE,
        ));
        assert!(decode_reputation_leaf_v1(&gitcoin_100).is_ok());

        // Non-zero reserved byte
        let mut bad_reserved = base;
        bad_reserved[76] = 1;
        assert_eq!(
            decode_reputation_leaf_v1(&bad_reserved).unwrap_err(),
            error!(PrizeSplitterError::InvalidReputationLeaf)
        );
    }

    #[test]
    fn rfc6962_merkle_proof_verifies_multi_size_trees_and_rejects_tampering() {
        for count in [1usize, 2, 3, 5, 11] {
            let leaves: Vec<[u8; 77]> = (0..count)
                .map(|i| {
                    encode_reputation_leaf_v1(&sample_leaf(
                        (i as u8) + 1,
                        (i as u32) * 10,
                        FLAG_POH_ELIGIBLE,
                    ))
                })
                .collect();
            let hashes: Vec<[u8; 32]> = leaves.iter().map(reputation_leaf_hash).collect();
            let (root, layers) = build_test_tree(&hashes);

            for i in 0..count {
                let proof = extract_test_proof(&layers, i);
                assert_eq!(proof.len(), expected_merkle_depth(count as u32).unwrap());
                assert!(verify_rfc6962_merkle_proof(
                    hashes[i],
                    i as u32,
                    count as u32,
                    &proof,
                    root
                ));

                // Wrong root fails
                let mut wrong_root = root;
                wrong_root[0] ^= 0x01;
                assert!(!verify_rfc6962_merkle_proof(
                    hashes[i],
                    i as u32,
                    count as u32,
                    &proof,
                    wrong_root
                ));

                // Tampered leaf hash fails
                let mut bad_leaf = hashes[i];
                bad_leaf[31] ^= 0x80;
                assert!(!verify_rfc6962_merkle_proof(
                    bad_leaf,
                    i as u32,
                    count as u32,
                    &proof,
                    root
                ));

                // Oversized index leaving non-zero remainder fails
                let bad_index = (i as u32) | (1u32 << proof.len().min(31));
                if proof.len() < 32 {
                    assert!(!verify_rfc6962_merkle_proof(
                        hashes[i],
                        bad_index,
                        count as u32,
                        &proof,
                        root
                    ));
                }

                // Wrong proof depth fails
                let mut padded_proof = proof.clone();
                padded_proof.push([0x55u8; 32]);
                assert!(!verify_rfc6962_merkle_proof(
                    hashes[i],
                    i as u32,
                    count as u32,
                    &padded_proof,
                    root
                ));

                // Tampered sibling fails (when proof non-empty)
                if !proof.is_empty() {
                    let mut bad_proof = proof.clone();
                    bad_proof[0][0] ^= 0xFF;
                    assert!(!verify_rfc6962_merkle_proof(
                        hashes[i],
                        i as u32,
                        count as u32,
                        &bad_proof,
                        root
                    ));
                }
            }
        }

        // Proof exceeding MAX_SNAPSHOT_MERKLE_DEPTH (32) fails
        let leaf_h = [0x22u8; 32];
        let oversized_proof = vec![[0x33u8; 32]; MAX_SNAPSHOT_MERKLE_DEPTH + 1];
        assert!(!verify_rfc6962_merkle_proof(
            leaf_h,
            0,
            1,
            &oversized_proof,
            leaf_h
        ));
    }

    #[test]
    fn compute_snapshot_share_weight_modes_caps_and_negative_karma() {
        let mut leaf = sample_leaf(0x05, 25, FLAG_POH_ELIGIBLE);
        leaf.karma = 425; // karma_bonus = 42
        leaf.reputation_micro_usdc = 25_999_999; // usdc_bonus = 25

        // Mode 0 (Equal) always returns 1
        assert_eq!(compute_snapshot_share_weight(&leaf, WEIGHTING_MODE_EQUAL).unwrap(), 1);

        // Mode 1 (Reputation weighted): 1 + 42 + 25 = 68
        assert_eq!(
            compute_snapshot_share_weight(&leaf, WEIGHTING_MODE_REPUTATION).unwrap(),
            68
        );

        // Negative karma contributes 0 (no underflow / wrap)
        leaf.karma = -500;
        leaf.reputation_micro_usdc = 5_000_000;
        assert_eq!(
            compute_snapshot_share_weight(&leaf, WEIGHTING_MODE_REPUTATION).unwrap(),
            6
        );

        // Extreme negative karma (i64::MIN) + 0 USDC returns base weight 1
        leaf.karma = i64::MIN;
        leaf.reputation_micro_usdc = 0;
        assert_eq!(
            compute_snapshot_share_weight(&leaf, WEIGHTING_MODE_REPUTATION).unwrap(),
            1
        );

        // OG69 +$100k boost caps cleanly at MAX_SNAPSHOT_SHARE_WEIGHT (10_000)
        leaf.karma = i64::MAX;
        leaf.reputation_micro_usdc = u64::MAX;
        assert_eq!(
            compute_snapshot_share_weight(&leaf, WEIGHTING_MODE_REPUTATION).unwrap(),
            MAX_SNAPSHOT_SHARE_WEIGHT
        );

        // Unknown weighting mode fails with InvalidWeightingMode
        assert_eq!(
            compute_snapshot_share_weight(&leaf, 2).unwrap_err(),
            error!(PrizeSplitterError::InvalidWeightingMode)
        );
    }
}
