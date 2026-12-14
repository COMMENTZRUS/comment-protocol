//! Deterministic Option 2A Top-30 Tally Engine for Comment Protocol (RISC Zero).
//!
//! Designed to run both natively (for unit/parity tests against TypeScript) and
//! inside a **RISC Zero zkVM** guest (Bonsai / Boundless) to produce a single
//! daily Groth16 proof verified on **both Ethereum (`RiscZeroTallyVerifier.sol`)
//! and Solana (`usdc-prize-splitter::sync_shares_with_risc0_proof`)**.
//!
//! Cryptographic parity with Option 3 (`src/lib/protocol/canonical-comment.ts`,
//! `src/lib/protocol/canonical-action.ts`, `src/lib/protocol/merkle.ts`,
//! `src/lib/prize-pools/ranking.ts`, and `scripts/verify-from-solana.mjs`):
//! - Comment Ed25519 domain: `COMMENT_PROTOCOL_COMMENT_V1`
//! - Vote Ed25519 domain: `COMMENT_PROTOCOL_VOTE_V1`
//! - Delete Ed25519 domain: `COMMENT_PROTOCOL_DELETE_V1`
//! - RFC-6962 domain-separated Merkle tree (`0x00` leaf prefix, `0x01` internal node prefix)
//! - Exact `unique(voter, comment_id)` vote deduplication (latest `created_at` wins)
//! - Self-votes (`voter == comment.author`) and author-deleted comments excluded
//! - Deterministic Top-30 sort: `(score DESC, comment_count DESC, wallet ASC)`

pub mod journal;
pub mod solana_verifier;

use ed25519_dalek::{Signature, Verifier, VerifyingKey};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};

pub const COMMENT_SIG_DOMAIN: &str = "COMMENT_PROTOCOL_COMMENT_V1";
pub const VOTE_SIG_DOMAIN: &str = "COMMENT_PROTOCOL_VOTE_V1";
pub const DELETE_SIG_DOMAIN: &str = "COMMENT_PROTOCOL_DELETE_V1";
pub const MAX_TOP_N: usize = 30;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CommentTarget {
    #[serde(rename = "type")]
    pub target_type: String,
    pub id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SignedCommentV1 {
    pub comment_id: String,
    pub cid: String,
    pub cid_hash: String,
    pub protocol: String,
    pub schema: String,
    pub author: String,
    pub target: CommentTarget,
    pub target_hash: String,
    pub parent: Option<String>,
    pub body: String,
    pub created_at: String,
    pub nonce: String,
    pub client: String,
    pub signature: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SignedVoteV1 {
    pub protocol: String,
    pub schema: String,
    pub voter: String,
    pub comment_id: String,
    pub comment_cid_hash: String,
    pub value: i8, // 1 = up, -1 = down, 0 = retract
    pub created_at: String,
    pub nonce: String,
    pub client: String,
    pub signature: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SignedDeleteV1 {
    pub protocol: String,
    pub schema: String,
    pub author: String,
    pub comment_id: String,
    pub comment_cid_hash: String,
    pub created_at: String,
    pub nonce: String,
    pub client: String,
    pub signature: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TallyWitness {
    pub epoch_date: String,
    pub pool_topic_hash: [u8; 32],
    pub daily_vote_root: [u8; 32],
    /// Optional Solana-pubkey -> 20-byte EVM payout address mapping for dual-chain settlement.
    #[serde(default)]
    pub evm_payout_addresses: BTreeMap<String, [u8; 20]>,
    pub comments: Vec<SignedCommentV1>,
    pub votes: Vec<SignedVoteV1>,
    pub deletes: Vec<SignedDeleteV1>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RankedWinner {
    pub rank: u8,
    pub wallet: String,
    pub wallet_bytes: [u8; 32],
    pub evm_address: [u8; 20],
    pub score: i64,
    pub comment_count: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TallyPublicValues {
    pub epoch_date: String,
    pub pool_topic_hash: [u8; 32],
    pub daily_vote_root: [u8; 32],
    pub winners: Vec<RankedWinner>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TallyError {
    InvalidPubkey(String),
    InvalidSignature(String),
    CidHashMismatch(String),
    InvalidVoteValue(i8),
}

pub fn sha256_bytes(input: &[u8]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(input);
    let out = hasher.finalize();
    let mut arr = [0u8; 32];
    arr.copy_from_slice(&out);
    arr
}

pub fn sha256_hex(input: &str) -> String {
    let bytes = sha256_bytes(input.as_bytes());
    let mut hex = String::with_capacity(64);
    for b in bytes {
        hex.push_str(&format!("{:02x}", b));
    }
    hex
}

/// RFC-6962 domain-separated Merkle root (`0x00` leaf prefix, `0x01` internal node prefix).
pub fn build_merkle_root(leaves: &[[u8; 32]]) -> Option<[u8; 32]> {
    if leaves.is_empty() {
        return None;
    }
    let mut layer: Vec<[u8; 32]> = leaves.to_vec();
    while layer.len() > 1 {
        let mut next = Vec::with_capacity((layer.len() + 1) / 2);
        let mut i = 0;
        while i < layer.len() {
            let left = layer[i];
            let right = if i + 1 < layer.len() { layer[i + 1] } else { left };
            let mut hasher = Sha256::new();
            hasher.update([0x01u8]);
            hasher.update(left);
            hasher.update(right);
            let digest = hasher.finalize();
            let mut node = [0u8; 32];
            node.copy_from_slice(&digest);
            next.push(node);
            i += 2;
        }
        layer = next;
    }
    Some(layer[0])
}

fn decode_pubkey(b58: &str) -> Result<[u8; 32], TallyError> {
    let raw = bs58::decode(b58)
        .into_vec()
        .map_err(|_| TallyError::InvalidPubkey(b58.to_string()))?;
    if raw.len() != 32 {
        return Err(TallyError::InvalidPubkey(b58.to_string()));
    }
    let mut out = [0u8; 32];
    out.copy_from_slice(&raw);
    Ok(out)
}

fn verify_ed25519(message: &str, sig_b58: &str, pubkey_b58: &str) -> Result<[u8; 32], TallyError> {
    let pk_bytes = decode_pubkey(pubkey_b58)?;
    let vk = VerifyingKey::from_bytes(&pk_bytes)
        .map_err(|_| TallyError::InvalidPubkey(pubkey_b58.to_string()))?;
    let sig_raw = bs58::decode(sig_b58)
        .into_vec()
        .map_err(|_| TallyError::InvalidSignature(sig_b58.to_string()))?;
    if sig_raw.len() != 64 {
        return Err(TallyError::InvalidSignature(sig_b58.to_string()));
    }
    let mut sig_arr = [0u8; 64];
    sig_arr.copy_from_slice(&sig_raw);
    let sig = Signature::from_bytes(&sig_arr);
    vk.verify(message.as_bytes(), &sig)
        .map_err(|_| TallyError::InvalidSignature(sig_b58.to_string()))?;
    Ok(pk_bytes)
}

pub fn verify_comment(c: &SignedCommentV1) -> Result<[u8; 32], TallyError> {
    if sha256_hex(&c.cid) != c.cid_hash {
        return Err(TallyError::CidHashMismatch(c.comment_id.clone()));
    }
    let parent = c.parent.as_deref().unwrap_or("");
    let body_hash = sha256_hex(&c.body);
    let msg = format!(
        "{}\n{}\n{}\n{}\n{}\n{}\n{}\n{}\n{}",
        COMMENT_SIG_DOMAIN,
        c.schema,
        c.author,
        c.target_hash,
        parent,
        body_hash,
        c.created_at,
        c.nonce,
        c.client
    );
    verify_ed25519(&msg, &c.signature, &c.author)
}

pub fn verify_vote(v: &SignedVoteV1) -> Result<[u8; 32], TallyError> {
    if v.value != 1 && v.value != -1 && v.value != 0 {
        return Err(TallyError::InvalidVoteValue(v.value));
    }
    let msg = format!(
        "{}\n{}\n{}\n{}\n{}\n{}\n{}\n{}\n{}",
        VOTE_SIG_DOMAIN,
        v.schema,
        v.voter,
        v.comment_id,
        v.comment_cid_hash,
        v.value,
        v.created_at,
        v.nonce,
        v.client
    );
    verify_ed25519(&msg, &v.signature, &v.voter)
}

pub fn verify_delete(d: &SignedDeleteV1) -> Result<[u8; 32], TallyError> {
    let msg = format!(
        "{}\n{}\n{}\n{}\n{}\n{}\n{}\n{}",
        DELETE_SIG_DOMAIN,
        d.schema,
        d.author,
        d.comment_id,
        d.comment_cid_hash,
        d.created_at,
        d.nonce,
        d.client
    );
    verify_ed25519(&msg, &d.signature, &d.author)
}

/// Core deterministic ZK tally function: verifies all signatures, enforces exact
/// `unique(voter, comment_id)` deduplication, excludes self-votes & tombstones,
/// and produces the exact Top-30 `TallyPublicValues` committed by the ZK guest.
pub fn compute_verified_top30(witness: &TallyWitness) -> Result<TallyPublicValues, TallyError> {
    let mut comments_by_id: BTreeMap<&str, (&SignedCommentV1, [u8; 32])> = BTreeMap::new();
    for c in &witness.comments {
        let author_bytes = verify_comment(c)?;
        comments_by_id.insert(c.comment_id.as_str(), (c, author_bytes));
    }

    let mut deleted_ids: BTreeSet<&str> = BTreeSet::new();
    for d in &witness.deletes {
        verify_delete(d)?;
        if let Some((target, _)) = comments_by_id.get(d.comment_id.as_str()) {
            if target.author == d.author && target.cid_hash == d.comment_cid_hash {
                deleted_ids.insert(d.comment_id.as_str());
            }
        }
    }

    // Deduplicate votes by (voter, comment_id): latest `created_at` wins.
    let mut latest_votes: BTreeMap<(&str, &str), &SignedVoteV1> = BTreeMap::new();
    for v in &witness.votes {
        verify_vote(v)?;
        let Some((target, _)) = comments_by_id.get(v.comment_id.as_str()) else {
            continue;
        };
        if target.cid_hash != v.comment_cid_hash {
            continue;
        }
        if v.voter == target.author {
            continue;
        }
        let key = (v.voter.as_str(), v.comment_id.as_str());
        match latest_votes.get(&key) {
            Some(prev) if v.created_at < prev.created_at => {}
            _ => {
                latest_votes.insert(key, v);
            }
        }
    }

    let mut score_by_comment: BTreeMap<&str, i64> = BTreeMap::new();
    for (id, _) in &comments_by_id {
        if !deleted_ids.contains(id) {
            score_by_comment.insert(id, 1);
        }
    }
    for v in latest_votes.values() {
        if let Some(sc) = score_by_comment.get_mut(v.comment_id.as_str()) {
            *sc += i64::from(v.value);
        }
    }

    let mut by_author: BTreeMap<&str, ([u8; 32], i64, u32)> = BTreeMap::new();
    for (id, (c, author_bytes)) in &comments_by_id {
        let Some(&sc) = score_by_comment.get(id) else {
            continue;
        };
        if sc <= 0 {
            continue;
        }
        let entry = by_author
            .entry(c.author.as_str())
            .or_insert((*author_bytes, 0, 0));
        entry.1 += sc;
        entry.2 += 1;
    }

    let mut ranked: Vec<(&str, [u8; 32], i64, u32)> = by_author
        .into_iter()
        .map(|(w, (bytes, sc, cnt))| (w, bytes, sc, cnt))
        .collect();

    ranked.sort_by(|a, b| {
        b.2.cmp(&a.2)
            .then_with(|| b.3.cmp(&a.3))
            .then_with(|| a.0.cmp(b.0))
    });
    ranked.truncate(MAX_TOP_N);

    let winners = ranked
        .into_iter()
        .enumerate()
        .map(|(idx, (w, bytes, sc, cnt))| RankedWinner {
            rank: (idx + 1) as u8,
            wallet: w.to_string(),
            wallet_bytes: bytes,
            evm_address: witness
                .evm_payout_addresses
                .get(w)
                .copied()
                .unwrap_or([0u8; 20]),
            score: sc,
            comment_count: cnt,
        })
        .collect();

    Ok(TallyPublicValues {
        epoch_date: witness.epoch_date.clone(),
        pool_topic_hash: witness.pool_topic_hash,
        daily_vote_root: witness.daily_vote_root,
        winners,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signer, SigningKey};

    fn kp(seed: u8) -> SigningKey {
        SigningKey::from_bytes(&[seed; 32])
    }

    fn pk_b58(sk: &SigningKey) -> String {
        bs58::encode(sk.verifying_key().as_bytes()).into_string()
    }

    fn make_comment(sk: &SigningKey, id: &str, body: &str) -> SignedCommentV1 {
        let author = pk_b58(sk);
        let target_url = "https://example.com/article";
        let target_hash = sha256_hex(&format!("url:{}", target_url));
        let cid = format!("QmTest{:0>40}", id);
        let cid_hash = sha256_hex(&cid);
        let created_at = "2026-12-14T00:00:00.000Z".to_string();
        let nonce = format!("n-{}", id);
        let client = "zk-test".to_string();
        let msg = format!(
            "{}\ncomment.v1\n{}\n{}\n\n{}\n{}\n{}\n{}",
            COMMENT_SIG_DOMAIN,
            author,
            target_hash,
            sha256_hex(body),
            created_at,
            nonce,
            client
        );
        let sig = bs58::encode(sk.sign(msg.as_bytes()).to_bytes()).into_string();
        SignedCommentV1 {
            comment_id: id.to_string(),
            cid,
            cid_hash,
            protocol: "comment-protocol".to_string(),
            schema: "comment.v1".to_string(),
            author,
            target: CommentTarget {
                target_type: "url".to_string(),
                id: target_url.to_string(),
            },
            target_hash,
            parent: None,
            body: body.to_string(),
            created_at,
            nonce,
            client,
            signature: sig,
        }
    }

    fn make_vote(sk: &SigningKey, c: &SignedCommentV1, value: i8, ts: &str, nonce: &str) -> SignedVoteV1 {
        let voter = pk_b58(sk);
        let client = "zk-test".to_string();
        let msg = format!(
            "{}\nvote.v1\n{}\n{}\n{}\n{}\n{}\n{}\n{}",
            VOTE_SIG_DOMAIN, voter, c.comment_id, c.cid_hash, value, ts, nonce, client
        );
        let sig = bs58::encode(sk.sign(msg.as_bytes()).to_bytes()).into_string();
        SignedVoteV1 {
            protocol: "comment-protocol".to_string(),
            schema: "vote.v1".to_string(),
            voter,
            comment_id: c.comment_id.clone(),
            comment_cid_hash: c.cid_hash.clone(),
            value,
            created_at: ts.to_string(),
            nonce: nonce.to_string(),
            client,
            signature: sig,
        }
    }

    fn make_delete(sk: &SigningKey, c: &SignedCommentV1) -> SignedDeleteV1 {
        let author = pk_b58(sk);
        let ts = "2026-12-14T01:00:00.000Z";
        let nonce = "del-1";
        let client = "zk-test";
        let msg = format!(
            "{}\ndelete.v1\n{}\n{}\n{}\n{}\n{}\n{}",
            DELETE_SIG_DOMAIN, author, c.comment_id, c.cid_hash, ts, nonce, client
        );
        let sig = bs58::encode(sk.sign(msg.as_bytes()).to_bytes()).into_string();
        SignedDeleteV1 {
            protocol: "comment-protocol".to_string(),
            schema: "delete.v1".to_string(),
            author,
            comment_id: c.comment_id.clone(),
            comment_cid_hash: c.cid_hash.clone(),
            created_at: ts.to_string(),
            nonce: nonce.to_string(),
            client: client.to_string(),
            signature: sig,
        }
    }

    #[test]
    fn dedup_self_vote_and_tombstone_parity() {
        let a1 = kp(1);
        let a2 = kp(2);
        let a3 = kp(3);
        let v1 = kp(10);
        let v2 = kp(11);

        let c1 = make_comment(&a1, "cmt_1", "first");
        let c2 = make_comment(&a2, "cmt_2", "second");
        let c3 = make_comment(&a3, "cmt_3", "deleted");

        let mut evm_payout_addresses = BTreeMap::new();
        evm_payout_addresses.insert(pk_b58(&a2), [0xABu8; 20]);

        let witness = TallyWitness {
            epoch_date: "2026-12-14".to_string(),
            pool_topic_hash: [7u8; 32],
            daily_vote_root: [9u8; 32],
            evm_payout_addresses,
            comments: vec![c1.clone(), c2.clone(), c3.clone()],
            votes: vec![
                // Two unique voters upvote c2 (plus a duplicate from v1) -> score 3
                make_vote(&v1, &c2, 1, "2026-12-14T00:01:00.000Z", "v1"),
                make_vote(&v1, &c2, 1, "2026-12-14T00:02:00.000Z", "v1-dup"),
                make_vote(&v2, &c2, 1, "2026-12-14T00:03:00.000Z", "v2"),
                // Self-vote on c1 must be ignored -> score stays 1
                make_vote(&a1, &c1, 1, "2026-12-14T00:04:00.000Z", "v-self"),
            ],
            deletes: vec![make_delete(&a3, &c3)],
        };

        let out = compute_verified_top30(&witness).expect("tally must verify");
        assert_eq!(out.winners.len(), 2);
        assert_eq!(out.winners[0].wallet, pk_b58(&a2));
        assert_eq!(out.winners[0].evm_address, [0xABu8; 20]);
        assert_eq!(out.winners[0].score, 3);
        assert_eq!(out.winners[1].wallet, pk_b58(&a1));
        assert_eq!(out.winners[1].score, 1);

        // Verify canonical 1,989-byte dual-chain RISC Zero journal round-trip
        let encoded = journal::encode_journal(&out).expect("journal encode");
        assert_eq!(encoded.len(), journal::JOURNAL_TOTAL_LEN);
        let decoded = journal::decode_journal(&encoded).expect("journal decode");
        assert_eq!(decoded.epoch_yyyymmdd, 20261214);
        assert_eq!(decoded.pool_topic_hash, [7u8; 32]);
        assert_eq!(decoded.daily_vote_root, [9u8; 32]);
        assert_eq!(decoded.winners.len(), 2);
        assert_eq!(decoded.winners[0].evm_address, [0xABu8; 20]);
        assert_eq!(decoded.winners[0].score, 3);
        assert_eq!(decoded.winners[1].score, 1);
    }

    #[test]
    fn tampered_vote_signature_fails() {
        let a1 = kp(1);
        let v1 = kp(10);
        let c1 = make_comment(&a1, "cmt_1", "hello");
        let mut bad_vote = make_vote(&v1, &c1, 1, "2026-12-14T00:01:00.000Z", "v1");
        bad_vote.value = -1; // tamper value after signing

        let witness = TallyWitness {
            epoch_date: "2026-12-14".to_string(),
            pool_topic_hash: [0u8; 32],
            daily_vote_root: [0u8; 32],
            evm_payout_addresses: BTreeMap::new(),
            comments: vec![c1],
            votes: vec![bad_vote],
            deletes: vec![],
        };
        assert!(matches!(
            compute_verified_top30(&witness),
            Err(TallyError::InvalidSignature(_))
        ));
    }
}
