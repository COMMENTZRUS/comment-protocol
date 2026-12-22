//! Deterministic Option 2A Top-30 Tally Engine for Comment Protocol (RISC Zero).
//!
//! Designed to run both natively (`cargo test`) and inside a **RISC Zero zkVM** guest
//! (Bonsai / Boundless) to produce a single daily Groth16 proof verified on **both
//! Ethereum (`RiscZeroTallyVerifier.sol`) and Solana (`usdc-prize-splitter`)**.
//!
//! Cryptographic soundness guarantees enforced inside the guest:
//! - Strict `protocol == "comment-protocol"`, schema, and control-char (`\r`/`\n`/`\0`) validation
//! - Strict Ed25519 signature verification (`verify_strict`) on every comment, vote, delete,
//!   and optional EVM payout address binding (`COMMENT_PROTOCOL_EVM_LINK_V1`)
//! - Recomputes `daily_vote_root` directly from verified comment + action RFC-6962 leaves
//!   (never copies an untrusted witness root!)
//! - Duplicate `comment_id` rejection, self-vote rejection, exact `unique(voter, comment_id)`
//!   deduplication with deterministic tie-breaking, checked arithmetic, and strict Gregorian epochs

pub mod journal;
pub mod solana_verifier;

use ed25519_dalek::{Signature, VerifyingKey};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};

pub const PROTOCOL_NAME: &str = "comment-protocol";
pub const COMMENT_SIG_DOMAIN: &str = "COMMENT_PROTOCOL_COMMENT_V1";
pub const VOTE_SIG_DOMAIN: &str = "COMMENT_PROTOCOL_VOTE_V1";
pub const DELETE_SIG_DOMAIN: &str = "COMMENT_PROTOCOL_DELETE_V1";
pub const EVM_LINK_SIG_DOMAIN: &str = "COMMENT_PROTOCOL_EVM_LINK_V1";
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

/// Cryptographically signed binding authorizing an EVM payout address for a Solana wallet.
/// Prevents any prover from substituting their own ETH address for a Top-30 winner.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SignedEvmBindingV1 {
    pub solana_wallet: String,
    pub evm_address: [u8; 20],
    pub signature: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TallyWitness {
    pub epoch_date: String,
    pub pool_topic_hash: [u8; 32],
    /// Optional cryptographically signed Solana -> EVM payout address authorizations.
    #[serde(default)]
    pub evm_bindings: Vec<SignedEvmBindingV1>,
    pub comments: Vec<SignedCommentV1>,
    pub votes: Vec<SignedVoteV1>,
    pub deletes: Vec<SignedDeleteV1>,
    /// Optional permissionless Solana Force-Include comments (`t: "fc"`) read directly from L1.
    #[serde(default)]
    pub forced_comments: Vec<SignedCommentV1>,
    /// Optional permissionless Solana Force-Include votes (`t: "fv"`) read directly from L1.
    #[serde(default)]
    pub forced_votes: Vec<SignedVoteV1>,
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
    /// Recomputed deterministically inside the guest from all verified comment/action leaves!
    pub daily_vote_root: [u8; 32],
    pub winners: Vec<RankedWinner>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TallyError {
    InvalidEpoch(&'static str),
    InvalidField(String),
    InvalidPubkey(String),
    InvalidSignature(String),
    CidHashMismatch(String),
    TargetHashMismatch(String),
    DuplicateCommentId(String),
    DuplicateCommentSignature(String),
    InvalidTimestamp(String),
    TimestampOutOfEpoch(String),
    InvalidVoteValue(i8),
    ArithmeticOverflow,
}

/// Canonical parsed RFC-3339 UTC timestamp (`YYYY-MM-DDTHH:MM:SS[.f...]Z`),
/// ordered strictly chronologically by `(epoch_yyyymmdd, day_secs, nanos)`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct ParsedUtcTimestamp {
    pub epoch_yyyymmdd: u32,
    pub day_secs: u32,
    pub nanos: u32,
}

fn parse_two_ascii_digits(bytes: &[u8]) -> Option<u32> {
    if bytes.len() != 2 || !bytes[0].is_ascii_digit() || !bytes[1].is_ascii_digit() {
        return None;
    }
    Some(((bytes[0] - b'0') as u32) * 10 + ((bytes[1] - b'0') as u32))
}

/// Strictly parses an RFC-3339 UTC timestamp (`YYYY-MM-DDTHH:MM:SSZ` or
/// `YYYY-MM-DDTHH:MM:SS.f{1..9}Z`) and validates Gregorian calendar bounds.
pub fn parse_rfc3339_utc(ts: &str) -> Result<ParsedUtcTimestamp, TallyError> {
    let b = ts.as_bytes();
    if b.len() < 20 || b[10] != b'T' || b[13] != b':' || b[16] != b':' || *b.last().unwrap() != b'Z' {
        return Err(TallyError::InvalidTimestamp(ts.to_string()));
    }
    let epoch_yyyymmdd = journal::parse_epoch_yyyymmdd(&ts[0..10])
        .map_err(|_| TallyError::InvalidTimestamp(ts.to_string()))?;
    let hour = parse_two_ascii_digits(&b[11..13])
        .ok_or_else(|| TallyError::InvalidTimestamp(ts.to_string()))?;
    let minute = parse_two_ascii_digits(&b[14..16])
        .ok_or_else(|| TallyError::InvalidTimestamp(ts.to_string()))?;
    let second = parse_two_ascii_digits(&b[17..19])
        .ok_or_else(|| TallyError::InvalidTimestamp(ts.to_string()))?;
    if hour > 23 || minute > 59 || second > 59 {
        return Err(TallyError::InvalidTimestamp(ts.to_string()));
    }

    let nanos = if b.len() == 20 {
        0u32
    } else {
        if b[19] != b'.' {
            return Err(TallyError::InvalidTimestamp(ts.to_string()));
        }
        let frac = &b[20..b.len() - 1];
        if frac.is_empty() || frac.len() > 9 || !frac.iter().all(|c| c.is_ascii_digit()) {
            return Err(TallyError::InvalidTimestamp(ts.to_string()));
        }
        let mut val: u32 = 0;
        for &digit in frac {
            val = val * 10 + (digit - b'0') as u32;
        }
        let scale = 10u32.pow((9 - frac.len()) as u32);
        val * scale
    };

    let day_secs = hour * 3600 + minute * 60 + second;
    Ok(ParsedUtcTimestamp {
        epoch_yyyymmdd,
        day_secs,
        nanos,
    })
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

fn format_evm_hex(addr: &[u8; 20]) -> String {
    let mut s = String::with_capacity(42);
    s.push_str("0x");
    for b in addr {
        s.push_str(&format!("{:02x}", b));
    }
    s
}

fn check_single_line(field: &str, value: &str) -> Result<(), TallyError> {
    if value.bytes().any(|b| b == b'\r' || b == b'\n' || b == 0) {
        return Err(TallyError::InvalidField(field.to_string()));
    }
    Ok(())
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

/// RFC-6962 `0x00`-prefixed leaf hash with explicit big-endian `u32` length-prefixed tag and fields,
/// preventing delimiter-injection collisions across arbitrary strings (such as `:` in IDs/nonces).
fn leaf_hash_len_prefixed(tag: &[u8], fields: &[&[u8]]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update([0x00u8]);
    hasher.update((tag.len() as u32).to_be_bytes());
    hasher.update(tag);
    hasher.update((fields.len() as u32).to_be_bytes());
    for field in fields {
        hasher.update((field.len() as u32).to_be_bytes());
        hasher.update(field);
    }
    let out = hasher.finalize();
    let mut arr = [0u8; 32];
    arr.copy_from_slice(&out);
    arr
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
    vk.verify_strict(message.as_bytes(), &sig)
        .map_err(|_| TallyError::InvalidSignature(sig_b58.to_string()))?;
    Ok(pk_bytes)
}

/// Returns true when `comment_id` uses the Phase 1 deterministic 64-char lowercase hex
/// content-addressed format (`sha256(canonicalJson(signedComment))`).
pub fn is_content_addressed_comment_id(id: &str) -> bool {
    id.len() == 64 && id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub fn verify_comment(c: &SignedCommentV1) -> Result<[u8; 32], TallyError> {
    if c.protocol != PROTOCOL_NAME || c.schema != "comment.v1" {
        return Err(TallyError::InvalidField("comment protocol/schema".to_string()));
    }
    if c.comment_id.is_empty() || c.cid.is_empty() {
        return Err(TallyError::InvalidField("empty comment_id or cid".to_string()));
    }
    if sha256_hex(&c.cid) != c.cid_hash {
        return Err(TallyError::CidHashMismatch(c.comment_id.clone()));
    }
    let expected_target_hash = sha256_hex(&format!("{}:{}", c.target.target_type, c.target.id));
    if expected_target_hash != c.target_hash {
        return Err(TallyError::TargetHashMismatch(c.comment_id.clone()));
    }
    let parent = c.parent.as_deref().unwrap_or("");
    check_single_line("comment_id", &c.comment_id)?;
    check_single_line("cid", &c.cid)?;
    check_single_line("cid_hash", &c.cid_hash)?;
    check_single_line("schema", &c.schema)?;
    check_single_line("author", &c.author)?;
    check_single_line("target_type", &c.target.target_type)?;
    check_single_line("target_id", &c.target.id)?;
    check_single_line("target_hash", &c.target_hash)?;
    check_single_line("parent", parent)?;
    check_single_line("created_at", &c.created_at)?;
    check_single_line("nonce", &c.nonce)?;
    check_single_line("client", &c.client)?;
    parse_rfc3339_utc(&c.created_at)?;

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
    if v.protocol != PROTOCOL_NAME || v.schema != "vote.v1" {
        return Err(TallyError::InvalidField("vote protocol/schema".to_string()));
    }
    if v.value != 1 && v.value != -1 && v.value != 0 {
        return Err(TallyError::InvalidVoteValue(v.value));
    }
    check_single_line("schema", &v.schema)?;
    check_single_line("voter", &v.voter)?;
    check_single_line("comment_id", &v.comment_id)?;
    check_single_line("comment_cid_hash", &v.comment_cid_hash)?;
    check_single_line("created_at", &v.created_at)?;
    check_single_line("nonce", &v.nonce)?;
    check_single_line("client", &v.client)?;
    parse_rfc3339_utc(&v.created_at)?;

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
    if d.protocol != PROTOCOL_NAME || d.schema != "delete.v1" {
        return Err(TallyError::InvalidField("delete protocol/schema".to_string()));
    }
    check_single_line("schema", &d.schema)?;
    check_single_line("author", &d.author)?;
    check_single_line("comment_id", &d.comment_id)?;
    check_single_line("comment_cid_hash", &d.comment_cid_hash)?;
    check_single_line("created_at", &d.created_at)?;
    check_single_line("nonce", &d.nonce)?;
    check_single_line("client", &d.client)?;
    parse_rfc3339_utc(&d.created_at)?;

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

pub fn verify_evm_binding(b: &SignedEvmBindingV1) -> Result<[u8; 32], TallyError> {
    check_single_line("solana_wallet", &b.solana_wallet)?;
    let msg = format!(
        "{}\n{}\n{}",
        EVM_LINK_SIG_DOMAIN,
        b.solana_wallet,
        format_evm_hex(&b.evm_address)
    );
    verify_ed25519(&msg, &b.signature, &b.solana_wallet)
}

/// Core deterministic ZK tally function:
/// - Validates Gregorian `epoch_date`
/// - Strictly verifies every Ed25519 comment, vote, delete, and EVM address binding signature
/// - Verifies `sha256("{target_type}:{target_id}") == target_hash` and RFC-3339 UTC `created_at`
///   bounded strictly to `witness.epoch_date`
/// - Rejects duplicate `comment_id` AND duplicate `(author, signature)` (blocking signature cloning)
/// - Uniformly deduplicates `comments`+`forced_comments`, `votes`+`forced_votes`, `deletes`,
///   and `evm_bindings` before hashing length-prefixed `commitment_leaves`
/// - Enforces exact `unique(voter, comment_id)` deduplication with deterministic tie-breaking on
///   `(parsed_created_at, nonce, value, signature)`
/// - Uses checked arithmetic throughout and ranks Top 30 by `(score DESC, comment_count DESC, wallet ASC)`
pub fn compute_verified_top30(witness: &TallyWitness) -> Result<TallyPublicValues, TallyError> {
    let epoch_num =
        journal::parse_epoch_yyyymmdd(&witness.epoch_date).map_err(TallyError::InvalidEpoch)?;

    let mut commitment_leaves: Vec<[u8; 32]> = Vec::new();

    // 1. Verify all EVM payout bindings, commit every unique binding into `commitment_leaves`,
    //    and apply deterministic latest-wins per-wallet resolution (without poisoning overwritten
    //    EVM addresses in `used_evm_addrs`).
    let mut seen_binding_leaves: BTreeSet<(&str, [u8; 20], &str)> = BTreeSet::new();
    let mut latest_evm_by_wallet: BTreeMap<&str, [u8; 20]> = BTreeMap::new();
    for binding in &witness.evm_bindings {
        verify_evm_binding(binding)?;
        if seen_binding_leaves.insert((
            binding.solana_wallet.as_str(),
            binding.evm_address,
            binding.signature.as_str(),
        )) {
            commitment_leaves.push(leaf_hash_len_prefixed(
                b"evm_binding",
                &[
                    binding.solana_wallet.as_bytes(),
                    &binding.evm_address,
                    binding.signature.as_bytes(),
                ],
            ));
        }
        if binding.evm_address == [0u8; 20] {
            latest_evm_by_wallet.remove(binding.solana_wallet.as_str());
        } else {
            latest_evm_by_wallet.insert(binding.solana_wallet.as_str(), binding.evm_address);
        }
    }
    // Enforce cross-wallet EVM address uniqueness in canonical sorted wallet order.
    let mut verified_evm_by_wallet: BTreeMap<&str, [u8; 20]> = BTreeMap::new();
    let mut used_evm_addrs: BTreeSet<[u8; 20]> = BTreeSet::new();
    for (wallet, addr) in latest_evm_by_wallet {
        if addr != [0u8; 20] && used_evm_addrs.insert(addr) {
            verified_evm_by_wallet.insert(wallet, addr);
        }
    }

    // 2. Verify and uniformly deduplicate `comments` + `forced_comments`.
    //    Reject duplicate `comment_id` AND cloned `(author, signature)` with fabricated IDs.
    let mut comments_by_id: BTreeMap<&str, (&SignedCommentV1, [u8; 32])> = BTreeMap::new();
    let mut seen_comment_sigs: BTreeSet<(&str, &str)> = BTreeSet::new();

    for c in &witness.comments {
        let author_bytes = verify_comment(c)?;
        let ts = parse_rfc3339_utc(&c.created_at)?;
        if ts.epoch_yyyymmdd != epoch_num {
            return Err(TallyError::TimestampOutOfEpoch(c.comment_id.clone()));
        }
        if comments_by_id.contains_key(c.comment_id.as_str()) {
            return Err(TallyError::DuplicateCommentId(c.comment_id.clone()));
        }
        if !seen_comment_sigs.insert((c.author.as_str(), c.signature.as_str())) {
            return Err(TallyError::DuplicateCommentSignature(c.comment_id.clone()));
        }
        comments_by_id.insert(c.comment_id.as_str(), (c, author_bytes));
    }

    for c in &witness.forced_comments {
        let author_bytes = verify_comment(c)?;
        let ts = parse_rfc3339_utc(&c.created_at)?;
        if ts.epoch_yyyymmdd != epoch_num {
            return Err(TallyError::TimestampOutOfEpoch(c.comment_id.clone()));
        }
        if let Some((existing, _)) = comments_by_id.get(c.comment_id.as_str()) {
            if existing.target_hash == c.target_hash
                && existing.cid_hash == c.cid_hash
                && existing.author == c.author
                && existing.signature == c.signature
            {
                continue;
            }
            return Err(TallyError::DuplicateCommentId(c.comment_id.clone()));
        }
        if !seen_comment_sigs.insert((c.author.as_str(), c.signature.as_str())) {
            return Err(TallyError::DuplicateCommentSignature(c.comment_id.clone()));
        }
        comments_by_id.insert(c.comment_id.as_str(), (c, author_bytes));
    }

    // Emit one canonical length-prefixed leaf per uniformly deduplicated comment.
    for (c, _) in comments_by_id.values() {
        commitment_leaves.push(leaf_hash_len_prefixed(
            b"comment",
            &[
                c.comment_id.as_bytes(),
                c.target_hash.as_bytes(),
                c.cid_hash.as_bytes(),
                c.author.as_bytes(),
                c.signature.as_bytes(),
            ],
        ));
    }

    // 3. Verify and uniformly deduplicate author deletes.
    let mut deleted_ids: BTreeSet<&str> = BTreeSet::new();
    let mut seen_deletes: BTreeSet<(&str, &str, &str, &str, &str)> = BTreeSet::new();
    for d in &witness.deletes {
        verify_delete(d)?;
        let ts = parse_rfc3339_utc(&d.created_at)?;
        if ts.epoch_yyyymmdd > epoch_num {
            return Err(TallyError::TimestampOutOfEpoch(d.comment_id.clone()));
        }
        if seen_deletes.insert((
            d.author.as_str(),
            d.comment_id.as_str(),
            d.comment_cid_hash.as_str(),
            d.nonce.as_str(),
            d.signature.as_str(),
        )) {
            commitment_leaves.push(leaf_hash_len_prefixed(
                b"delete",
                &[
                    d.comment_id.as_bytes(),
                    d.comment_cid_hash.as_bytes(),
                    d.author.as_bytes(),
                    d.created_at.as_bytes(),
                    d.nonce.as_bytes(),
                    d.signature.as_bytes(),
                ],
            ));
        }
        if let Some((target, _)) = comments_by_id.get(d.comment_id.as_str()) {
            if target.author == d.author && target.cid_hash == d.comment_cid_hash {
                deleted_ids.insert(d.comment_id.as_str());
            }
        }
    }

    // 4. Verify and uniformly deduplicate `votes` + `forced_votes` before hashing leaves.
    //    Resolve unique `(voter, comment_id)` deterministically on `(parsed_ts, nonce, value, signature)`.
    let mut seen_votes: BTreeSet<(&str, &str, &str, i8, &str, &str, &str)> = BTreeSet::new();
    let mut latest_votes: BTreeMap<(&str, &str), (ParsedUtcTimestamp, &SignedVoteV1)> =
        BTreeMap::new();
    for v in witness.votes.iter().chain(witness.forced_votes.iter()) {
        verify_vote(v)?;
        let v_ts = parse_rfc3339_utc(&v.created_at)?;
        if v_ts.epoch_yyyymmdd > epoch_num {
            return Err(TallyError::TimestampOutOfEpoch(v.comment_id.clone()));
        }
        if seen_votes.insert((
            v.voter.as_str(),
            v.comment_id.as_str(),
            v.comment_cid_hash.as_str(),
            v.value,
            v.created_at.as_str(),
            v.nonce.as_str(),
            v.signature.as_str(),
        )) {
            let val_byte = [v.value as u8];
            commitment_leaves.push(leaf_hash_len_prefixed(
                b"vote",
                &[
                    v.voter.as_bytes(),
                    v.comment_id.as_bytes(),
                    v.comment_cid_hash.as_bytes(),
                    &val_byte,
                    v.created_at.as_bytes(),
                    v.nonce.as_bytes(),
                    v.signature.as_bytes(),
                ],
            ));
        }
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
        let cand_rank = (v_ts, v.nonce.as_str(), v.value, v.signature.as_str());
        match latest_votes.get(&key) {
            Some(&(prev_ts, prev))
                if cand_rank
                    <= (prev_ts, prev.nonce.as_str(), prev.value, prev.signature.as_str()) => {}
            _ => {
                latest_votes.insert(key, (v_ts, v));
            }
        }
    }

    // Deterministically compute `daily_vote_root` over all sorted unique verified leaves.
    commitment_leaves.sort();
    commitment_leaves.dedup();
    let daily_vote_root = build_merkle_root(&commitment_leaves).unwrap_or_else(|| {
        leaf_hash_len_prefixed(
            b"empty_epoch",
            &[witness.epoch_date.as_bytes(), &witness.pool_topic_hash],
        )
    });

    let mut score_by_comment: BTreeMap<&str, i64> = BTreeMap::new();
    for id in comments_by_id.keys() {
        if !deleted_ids.contains(id) {
            score_by_comment.insert(id, 1);
        }
    }
    for &(_, v) in latest_votes.values() {
        if let Some(sc) = score_by_comment.get_mut(v.comment_id.as_str()) {
            *sc = sc
                .checked_add(i64::from(v.value))
                .ok_or(TallyError::ArithmeticOverflow)?;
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
        entry.1 = entry
            .1
            .checked_add(sc)
            .ok_or(TallyError::ArithmeticOverflow)?;
        entry.2 = entry
            .2
            .checked_add(1)
            .ok_or(TallyError::ArithmeticOverflow)?;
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
            evm_address: verified_evm_by_wallet.get(w).copied().unwrap_or([0u8; 20]),
            score: sc,
            comment_count: cnt,
        })
        .collect();

    Ok(TallyPublicValues {
        epoch_date: witness.epoch_date.clone(),
        pool_topic_hash: witness.pool_topic_hash,
        daily_vote_root,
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

    fn make_comment_at(sk: &SigningKey, id: &str, body: &str, created_at: &str) -> SignedCommentV1 {
        let author = pk_b58(sk);
        let target_url = "https://example.com/article";
        let target_hash = sha256_hex(&format!("url:{}", target_url));
        let cid = format!("QmTest{:0>40}", id);
        let cid_hash = sha256_hex(&cid);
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
            created_at: created_at.to_string(),
            nonce,
            client,
            signature: sig,
        }
    }

    fn make_comment(sk: &SigningKey, id: &str, body: &str) -> SignedCommentV1 {
        make_comment_at(sk, id, body, "2026-12-14T00:00:00.000Z")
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

    fn make_evm_binding(sk: &SigningKey, evm_address: [u8; 20]) -> SignedEvmBindingV1 {
        let solana_wallet = pk_b58(sk);
        let msg = format!(
            "{}\n{}\n{}",
            EVM_LINK_SIG_DOMAIN,
            solana_wallet,
            format_evm_hex(&evm_address)
        );
        let sig = bs58::encode(sk.sign(msg.as_bytes()).to_bytes()).into_string();
        SignedEvmBindingV1 {
            solana_wallet,
            evm_address,
            signature: sig,
        }
    }

    #[test]
    fn dedup_self_vote_tombstone_and_signed_evm_binding() {
        let a1 = kp(1);
        let a2 = kp(2);
        let a3 = kp(3);
        let v1 = kp(10);
        let v2 = kp(11);

        let c1 = make_comment(&a1, "cmt_1", "first");
        let c2 = make_comment(&a2, "cmt_2", "second");
        let c3 = make_comment(&a3, "cmt_3", "deleted");

        let witness = TallyWitness {
            epoch_date: "2026-12-14".to_string(),
            pool_topic_hash: [7u8; 32],
            evm_bindings: vec![make_evm_binding(&a2, [0xABu8; 20])],
            comments: vec![c1.clone(), c2.clone(), c3.clone()],
            votes: vec![
                make_vote(&v1, &c2, 1, "2026-12-14T00:01:00.000Z", "v1"),
                make_vote(&v1, &c2, 1, "2026-12-14T00:02:00.000Z", "v1-dup"),
                make_vote(&v2, &c2, 1, "2026-12-14T00:03:00.000Z", "v2"),
                make_vote(&a1, &c1, 1, "2026-12-14T00:04:00.000Z", "v-self"),
            ],
            deletes: vec![make_delete(&a3, &c3)],
            forced_comments: vec![],
            forced_votes: vec![],
        };

        let out = compute_verified_top30(&witness).expect("tally must verify");
        assert_ne!(out.daily_vote_root, [0u8; 32]);
        assert_eq!(out.winners.len(), 2);
        assert_eq!(out.winners[0].wallet, pk_b58(&a2));
        assert_eq!(out.winners[0].evm_address, [0xABu8; 20]);
        assert_eq!(out.winners[0].score, 3);
        assert_eq!(out.winners[1].wallet, pk_b58(&a1));
        assert_eq!(out.winners[1].score, 1);

        let encoded = journal::encode_journal(&out).expect("journal encode");
        assert_eq!(encoded.len(), journal::JOURNAL_TOTAL_LEN);
        let decoded = journal::decode_journal(&encoded).expect("journal decode");
        assert_eq!(decoded.epoch_yyyymmdd, 20261214);
        assert_eq!(decoded.daily_vote_root, out.daily_vote_root);
        assert_eq!(decoded.winners[0].evm_address, [0xABu8; 20]);
    }

    #[test]
    fn rejects_invalid_epoch_duplicate_comment_and_forged_evm_binding() {
        let a1 = kp(1);
        let c1 = make_comment(&a1, "cmt_1", "hello");

        // 1. Invalid far-future / malformed Gregorian epoch
        let bad_epoch = TallyWitness {
            epoch_date: "9999-99-99".to_string(),
            pool_topic_hash: [0u8; 32],
            evm_bindings: vec![],
            comments: vec![c1.clone()],
            votes: vec![],
            deletes: vec![],
            forced_comments: vec![],
            forced_votes: vec![],
        };
        assert!(matches!(
            compute_verified_top30(&bad_epoch),
            Err(TallyError::InvalidEpoch(_))
        ));

        // 2. Duplicate comment_id must fail
        let dup_comment = TallyWitness {
            epoch_date: "2026-12-14".to_string(),
            pool_topic_hash: [0u8; 32],
            evm_bindings: vec![],
            comments: vec![c1.clone(), c1.clone()],
            votes: vec![],
            deletes: vec![],
            forced_comments: vec![],
            forced_votes: vec![],
        };
        assert!(matches!(
            compute_verified_top30(&dup_comment),
            Err(TallyError::DuplicateCommentId(_))
        ));

        // 3. Forged EVM address binding (prover swaps evm_address after signature)
        let mut forged_bind = make_evm_binding(&a1, [0x11u8; 20]);
        forged_bind.evm_address = [0x99u8; 20];
        let bad_bind = TallyWitness {
            epoch_date: "2026-12-14".to_string(),
            pool_topic_hash: [0u8; 32],
            evm_bindings: vec![forged_bind],
            comments: vec![c1],
            votes: vec![],
            deletes: vec![],
            forced_comments: vec![],
            forced_votes: vec![],
        };
        assert!(matches!(
            compute_verified_top30(&bad_bind),
            Err(TallyError::InvalidSignature(_))
        ));
    }

    #[test]
    fn tampered_vote_signature_fails() {
        let a1 = kp(1);
        let v1 = kp(10);
        let c1 = make_comment(&a1, "cmt_1", "hello");
        let mut bad_vote = make_vote(&v1, &c1, 1, "2026-12-14T00:01:00.000Z", "v1");
        bad_vote.value = -1;

        let witness = TallyWitness {
            epoch_date: "2026-12-14".to_string(),
            pool_topic_hash: [0u8; 32],
            evm_bindings: vec![],
            comments: vec![c1],
            votes: vec![bad_vote],
            deletes: vec![],
            forced_comments: vec![],
            forced_votes: vec![],
        };
        assert!(matches!(
            compute_verified_top30(&witness),
            Err(TallyError::InvalidSignature(_))
        ));
    }

    #[test]
    fn forced_solana_comments_and_votes_fold_into_tally_and_deduplicate() {
        let a1 = kp(1);
        let a2 = kp(2);
        let v1 = kp(10);
        let v2 = kp(11);

        let c1 = make_comment_at(
            &a1,
            &sha256_hex("canonical-c1"),
            "normal comment",
            "2026-12-21T00:00:00.000Z",
        );
        let c_forced = make_comment_at(
            &a2,
            &sha256_hex("canonical-forced"),
            "censored comment forced on L1",
            "2026-12-21T00:10:00.000Z",
        );
        assert!(is_content_addressed_comment_id(&c1.comment_id));
        assert!(is_content_addressed_comment_id(&c_forced.comment_id));

        let fv1 = make_vote(&v1, &c_forced, 1, "2026-12-21T01:00:00.000Z", "fv1");
        let fv2 = make_vote(&v2, &c_forced, 1, "2026-12-21T01:05:00.000Z", "fv2");

        let witness = TallyWitness {
            epoch_date: "2026-12-21".to_string(),
            pool_topic_hash: [0x55u8; 32],
            evm_bindings: vec![],
            comments: vec![c1.clone()],
            votes: vec![fv1.clone()],
            deletes: vec![],
            // Include duplicate of c1 + brand-new forced comment c_forced, and duplicate vote fv1
            forced_comments: vec![c1.clone(), c_forced.clone()],
            forced_votes: vec![fv1.clone(), fv2.clone()],
        };

        let out = compute_verified_top30(&witness).expect("forced tally must succeed");
        assert_eq!(out.winners.len(), 2);
        assert_eq!(out.winners[0].wallet, pk_b58(&a2));
        assert_eq!(out.winners[0].score, 3); // 1 base + 2 upvotes
        assert_eq!(out.winners[1].wallet, pk_b58(&a1));
        assert_eq!(out.winners[1].score, 1);

        // Uniform deduplication invariant: placing all items in comments/votes produces the EXACT same root
        let canonical_witness = TallyWitness {
            epoch_date: "2026-12-21".to_string(),
            pool_topic_hash: [0x55u8; 32],
            evm_bindings: vec![],
            comments: vec![c1, c_forced],
            votes: vec![fv1, fv2],
            deletes: vec![],
            forced_comments: vec![],
            forced_votes: vec![],
        };
        let canonical_out = compute_verified_top30(&canonical_witness).expect("canonical tally");
        assert_eq!(out.daily_vote_root, canonical_out.daily_vote_root);
        assert_eq!(out.winners, canonical_out.winners);
    }

    #[test]
    fn crit2_rejects_cloned_signature_with_fabricated_comment_id() {
        let attacker = kp(7);
        let original = make_comment(&attacker, "cmt_real", "one signature");
        let mut cloned = original.clone();
        cloned.comment_id = "cmt_fake_clone_2".to_string();
        cloned.cid = "QmFakeCloneCid000000000000000000000000000002".to_string();
        cloned.cid_hash = sha256_hex(&cloned.cid);

        // Cloning a signature under a fabricated comment_id in `comments` MUST fail
        let witness = TallyWitness {
            epoch_date: "2026-12-14".to_string(),
            pool_topic_hash: [1u8; 32],
            evm_bindings: vec![],
            comments: vec![original.clone(), cloned.clone()],
            votes: vec![],
            deletes: vec![],
            forced_comments: vec![],
            forced_votes: vec![],
        };
        assert!(matches!(
            compute_verified_top30(&witness),
            Err(TallyError::DuplicateCommentSignature(_))
        ));

        // Same attack split across `comments` and `forced_comments` MUST also fail
        let split_witness = TallyWitness {
            epoch_date: "2026-12-14".to_string(),
            pool_topic_hash: [1u8; 32],
            evm_bindings: vec![],
            comments: vec![original],
            votes: vec![],
            deletes: vec![],
            forced_comments: vec![cloned],
            forced_votes: vec![],
        };
        assert!(matches!(
            compute_verified_top30(&split_witness),
            Err(TallyError::DuplicateCommentSignature(_))
        ));
    }

    #[test]
    fn high8_rejects_target_hash_mismatch_and_invalid_or_out_of_epoch_timestamps() {
        let a1 = kp(1);
        let v1 = kp(10);

        // 1. Tampered target.id not matching target_hash MUST fail
        let mut bad_target = make_comment(&a1, "cmt_bad_target", "hello");
        bad_target.target.id = "https://evil.example.com/other".to_string();
        let w_bad_target = TallyWitness {
            epoch_date: "2026-12-14".to_string(),
            pool_topic_hash: [1u8; 32],
            evm_bindings: vec![],
            comments: vec![bad_target],
            votes: vec![],
            deletes: vec![],
            forced_comments: vec![],
            forced_votes: vec![],
        };
        assert!(matches!(
            compute_verified_top30(&w_bad_target),
            Err(TallyError::TargetHashMismatch(_))
        ));

        // 2. Comment from yesterday (2026-12-13) replayed into 2026-12-14 epoch MUST fail
        let old_comment = make_comment_at(&a1, "cmt_old", "replay", "2026-12-13T23:59:59Z");
        let w_old = TallyWitness {
            epoch_date: "2026-12-14".to_string(),
            pool_topic_hash: [1u8; 32],
            evm_bindings: vec![],
            comments: vec![old_comment],
            votes: vec![],
            deletes: vec![],
            forced_comments: vec![],
            forced_votes: vec![],
        };
        assert!(matches!(
            compute_verified_top30(&w_old),
            Err(TallyError::TimestampOutOfEpoch(_))
        ));

        // 3. Non-RFC3339 vote created_at ("z" sort manipulation attack) MUST fail
        let c_ok = make_comment(&a1, "cmt_ok", "valid");
        let bad_ts_vote = make_vote(&v1, &c_ok, 1, "z", "n1");
        let w_bad_ts = TallyWitness {
            epoch_date: "2026-12-14".to_string(),
            pool_topic_hash: [1u8; 32],
            evm_bindings: vec![],
            comments: vec![c_ok],
            votes: vec![bad_ts_vote],
            deletes: vec![],
            forced_comments: vec![],
            forced_votes: vec![],
        };
        assert!(matches!(
            compute_verified_top30(&w_bad_ts),
            Err(TallyError::InvalidTimestamp(_))
        ));

        // 4. Fractional UTC timestamps parse & compare numerically (.5Z > .123Z)
        let t_a = parse_rfc3339_utc("2026-12-14T00:01:00.123Z").unwrap();
        let t_b = parse_rfc3339_utc("2026-12-14T00:01:00.5Z").unwrap();
        assert!(t_b > t_a);
        assert!(parse_rfc3339_utc("2026-12-14T00:01:00+00:00").is_err());
        assert!(parse_rfc3339_utc("2026-12-14t00:01:00z").is_err());
    }

    #[test]
    fn high8_deterministic_vote_tie_breaking_independent_of_input_order() {
        let a1 = kp(1);
        let v1 = kp(10);
        let c1 = make_comment(&a1, "cmt_tie", "content");

        // Same voter, same comment, identical (created_at, nonce), conflicting value (+1 vs -1)
        let up = make_vote(&v1, &c1, 1, "2026-12-14T12:00:00.000Z", "same-nonce");
        let down = make_vote(&v1, &c1, -1, "2026-12-14T12:00:00.000Z", "same-nonce");

        let w1 = TallyWitness {
            epoch_date: "2026-12-14".to_string(),
            pool_topic_hash: [2u8; 32],
            evm_bindings: vec![],
            comments: vec![c1.clone()],
            votes: vec![up.clone(), down.clone()],
            deletes: vec![],
            forced_comments: vec![],
            forced_votes: vec![],
        };
        let w2 = TallyWitness {
            epoch_date: "2026-12-14".to_string(),
            pool_topic_hash: [2u8; 32],
            evm_bindings: vec![],
            comments: vec![c1],
            votes: vec![down, up],
            deletes: vec![],
            forced_comments: vec![],
            forced_votes: vec![],
        };

        let out1 = compute_verified_top30(&w1).expect("order 1");
        let out2 = compute_verified_top30(&w2).expect("order 2");
        assert_eq!(out1.winners, out2.winners);
        assert_eq!(out1.daily_vote_root, out2.daily_vote_root);
        // +1 > -1 breaks tie deterministically -> score == 2
        assert_eq!(out1.winners[0].score, 2);
    }

    #[test]
    fn high8_evm_bindings_committed_to_root_and_latest_wins_without_poisoning() {
        let a1 = kp(1);
        let a2 = kp(2);
        let c1 = make_comment(&a1, "cmt_1", "one");
        let c2 = make_comment(&a2, "cmt_2", "two");

        // Wallet a1 binds 0x11, then updates to 0x22; wallet a2 binds 0x11 (must NOT be poisoned!)
        let b_a1_old = make_evm_binding(&a1, [0x11u8; 20]);
        let b_a1_new = make_evm_binding(&a1, [0x22u8; 20]);
        let b_a2 = make_evm_binding(&a2, [0x11u8; 20]);

        let w_with_bindings = TallyWitness {
            epoch_date: "2026-12-14".to_string(),
            pool_topic_hash: [3u8; 32],
            evm_bindings: vec![b_a1_old, b_a1_new, b_a2],
            comments: vec![c1.clone(), c2.clone()],
            votes: vec![],
            deletes: vec![],
            forced_comments: vec![],
            forced_votes: vec![],
        };
        let w_without_bindings = TallyWitness {
            epoch_date: "2026-12-14".to_string(),
            pool_topic_hash: [3u8; 32],
            evm_bindings: vec![],
            comments: vec![c1, c2],
            votes: vec![],
            deletes: vec![],
            forced_comments: vec![],
            forced_votes: vec![],
        };

        let out_bound = compute_verified_top30(&w_with_bindings).expect("bound tally");
        let out_unbound = compute_verified_top30(&w_without_bindings).expect("unbound tally");

        // Dropping EVM bindings MUST change daily_vote_root!
        assert_ne!(out_bound.daily_vote_root, out_unbound.daily_vote_root);

        let w_a1 = out_bound
            .winners
            .iter()
            .find(|w| w.wallet == pk_b58(&a1))
            .unwrap();
        let w_a2 = out_bound
            .winners
            .iter()
            .find(|w| w.wallet == pk_b58(&a2))
            .unwrap();
        assert_eq!(w_a1.evm_address, [0x22u8; 20]);
        assert_eq!(w_a2.evm_address, [0x11u8; 20]);
    }
}
