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

pub mod evm_sig;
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
pub const SESSION_DELEGATE_SIG_DOMAIN: &str = "COMMENT_PROTOCOL_DELEGATE_V1";
pub const SESSION_DELEGATE_ACK_SIG_DOMAIN: &str = "COMMENT_PROTOCOL_DELEGATE_ACK_V1";
pub const MAX_TOP_N: usize = 30;
/// Daily prize pool cutoff: 08:00 UTC (3:00 AM EST / Midnight PST),
/// matching `src/lib/prize-pools/config.ts` (`DAILY_CUTOFF_UTC_HOUR = 8`).
pub const DAILY_CUTOFF_UTC_HOUR: u32 = 8;
pub const DAILY_CUTOFF_UTC_SECS: u32 = DAILY_CUTOFF_UTC_HOUR * 3600;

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

/// Cryptographically dual-signed binding authorizing an EVM payout address for a Solana wallet.
/// Requires BOTH:
/// 1. Solana Ed25519 `signature` by `solana_wallet` over:
///    `COMMENT_PROTOCOL_EVM_LINK_V1\n{solana_wallet}\n{evm_address_hex}\n{created_at}\n{nonce}`
/// 2. Ethereum EIP-191 `personal_sign` secp256k1 `evm_signature` (65-byte hex, strict EIP-2 low-S)
///    recovering `evm_address` over the exact same message (omitted only when unbinding to `[0u8; 20]`).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SignedEvmBindingV1 {
    pub solana_wallet: String,
    pub evm_address: [u8; 20],
    pub created_at: String,
    pub nonce: String,
    pub signature: String,
    #[serde(default)]
    pub evm_signature: String,
}

/// Mutually signed certificate authorizing an ephemeral delegated session key
/// to post/vote/delete on behalf of a canonical `owner_wallet` until `expires_at` (RFC-3339 UTC).
/// Requires BOTH `signature` (by `owner_wallet` over `COMMENT_PROTOCOL_DELEGATE_V1`) AND
/// `session_signature` (by `session_pubkey` over `COMMENT_PROTOCOL_DELEGATE_ACK_V1`) to prevent
/// unilateral session-key takeover.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SignedSessionDelegationV1 {
    pub owner_wallet: String,
    pub session_pubkey: String,
    pub expires_at: String,
    pub signature: String,
    pub session_signature: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TallyWitness {
    pub epoch_date: String,
    /// Canonical prize pool scope type ("domain" | "topic" | "board").
    /// Verified inside the guest against `pool_topic_hash` and every comment's `target`.
    pub pool_topic_type: String,
    /// Canonical prize pool scope key (e.g. "nytimes.com", "<targetHash>", "topnews:crypto").
    pub pool_topic_key: String,
    pub pool_topic_hash: [u8; 32],
    /// Optional cryptographically signed Solana -> EVM payout address authorizations.
    #[serde(default)]
    pub evm_bindings: Vec<SignedEvmBindingV1>,
    /// Optional cryptographically signed canonical-wallet -> delegated session key certificates.
    #[serde(default)]
    pub session_delegations: Vec<SignedSessionDelegationV1>,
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
    CommentIdMismatch(String),
    CidHashMismatch(String),
    TargetHashMismatch(String),
    PoolScopeMismatch(String),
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

/// Computes the next Gregorian calendar date (`YYYYMMDD`) for an already-validated epoch.
pub fn next_epoch_yyyymmdd(epoch: u32) -> Result<u32, TallyError> {
    if !journal::is_valid_epoch_yyyymmdd(epoch) {
        return Err(TallyError::InvalidEpoch("invalid epoch_yyyymmdd"));
    }
    let mut year = epoch / 10_000;
    let mut month = (epoch / 100) % 100;
    let mut day = epoch % 100;
    let is_leap = (year % 4 == 0 && year % 100 != 0) || (year % 400 == 0);
    let max_day = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if is_leap {
                29
            } else {
                28
            }
        }
        _ => return Err(TallyError::InvalidEpoch("invalid month")),
    };
    if day < max_day {
        day += 1;
    } else {
        day = 1;
        if month < 12 {
            month += 1;
        } else {
            month = 1;
            year += 1;
        }
    }
    Ok(year * 10_000 + month * 100 + day)
}

/// Returns the half-open `[start, end)` UTC bounds for a PST prize-pool epoch (`08:00 UTC` cutoff):
/// `[YYYY-MM-DD T08:00:00.000000000Z, (YYYY-MM-DD + 1) T08:00:00.000000000Z)`.
pub fn epoch_window_bounds(
    epoch_num: u32,
) -> Result<(ParsedUtcTimestamp, ParsedUtcTimestamp), TallyError> {
    let next_day = next_epoch_yyyymmdd(epoch_num)?;
    let start = ParsedUtcTimestamp {
        epoch_yyyymmdd: epoch_num,
        day_secs: DAILY_CUTOFF_UTC_SECS,
        nanos: 0,
    };
    let end = ParsedUtcTimestamp {
        epoch_yyyymmdd: next_day,
        day_secs: DAILY_CUTOFF_UTC_SECS,
        nanos: 0,
    };
    Ok((start, end))
}

/// Computes the canonical SHA-256 prize pool topic hash:
/// `sha256("comment-protocol:pool:v1:{topic_type}:{topic_key}")`.
pub fn compute_pool_topic_hash(topic_type: &str, topic_key: &str) -> [u8; 32] {
    sha256_bytes(format!("comment-protocol:pool:v1:{}:{}", topic_type, topic_key).as_bytes())
}

fn strip_www(host: &str) -> &str {
    host.strip_prefix("www.").unwrap_or(host)
}

fn host_matches_domain(candidate_host: &str, domain_apex: &str) -> bool {
    let norm_cand = strip_www(candidate_host);
    let norm_dom = strip_www(domain_apex);
    if norm_cand.is_empty() || norm_dom.is_empty() {
        return false;
    }
    norm_cand == norm_dom
        || (norm_cand.len() > norm_dom.len()
            && norm_cand.ends_with(norm_dom)
            && norm_cand.as_bytes()[norm_cand.len() - norm_dom.len() - 1] == b'.')
}

/// Parses an `http://` or `https://` URL into `(lowercase_host, path, has_non_default_port)`
/// with zero external crates. Rejects embedded userinfo (`@`), backslashes, whitespace, and port `:0`.
fn parse_http_url_host_and_path(raw: &str) -> Option<(String, &str, bool)> {
    let (default_port, rest): (u16, &str) =
        if raw.len() >= 8 && raw[..8].eq_ignore_ascii_case("https://") {
            (443, &raw[8..])
        } else if raw.len() >= 7 && raw[..7].eq_ignore_ascii_case("http://") {
            (80, &raw[7..])
        } else {
            return None;
        };
    let auth_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let authority = &rest[..auth_end];
    if authority.is_empty()
        || authority.contains('@')
        || authority.contains('\\')
        || authority.chars().any(|c| c.is_whitespace())
    {
        return None;
    }

    let mut has_non_default_port = false;
    let host_raw = if authority.starts_with('[') {
        let close = authority.find(']')?;
        let after = &authority[close + 1..];
        if !after.is_empty() {
            let port_str = after.strip_prefix(':')?;
            let port: u16 = port_str.parse().ok()?;
            if port == 0 {
                return None;
            }
            if port != default_port {
                has_non_default_port = true;
            }
        }
        &authority[..=close]
    } else if let Some(colon) = authority.find(':') {
        let port_str = &authority[colon + 1..];
        if port_str.is_empty() || port_str.contains(':') {
            return None;
        }
        let port: u16 = port_str.parse().ok()?;
        if port == 0 {
            return None;
        }
        if port != default_port {
            has_non_default_port = true;
        }
        &authority[..colon]
    } else {
        authority
    };

    let host = host_raw.trim_end_matches('.').to_ascii_lowercase();
    if host.is_empty() {
        return None;
    }

    let tail = &rest[auth_end..];
    let path = if tail.starts_with('/') {
        let path_end = tail.find(['?', '#']).unwrap_or(tail.len());
        &tail[..path_end]
    } else {
        ""
    };
    Some((host, path, has_non_default_port))
}

fn is_canonical_topnews_board_slug(slug: &str) -> bool {
    matches!(
        slug,
        // Main hub (11)
        "ai"
            | "crypto"
            | "memecoins"
            | "podcasts"
            | "nft"
            | "desci"
            | "film"
            | "gaming"
            | "awesome-news"
            | "a-rich-mans-news"
            | "brutal-news"
            // Denizen hub (8)
            | "good-books"
            | "open-source-ai"
            | "cool-hardware"
            | "nature"
            | "health-and-fitness"
            | "ai-agriculture"
            | "online-courses"
            | "travel-destinations"
            // Degen hub (8)
            | "dark-ai"
            | "robotics"
            | "cyberhacks"
            | "psychedelia"
            | "gangsta-rap"
            | "politics"
            | "sportsbetting"
            | "degen"
    )
}

/// Hub-scoped TopNews board resolution from a URL pathname.
/// Matches `src/lib/protocol/category.ts` strictly: rejects cross-hub mixing (e.g. `/degen/crypto/`)
/// and only maps legacy `/degen/item/...` & `/degen/headline/...` to `"degen"`.
fn resolve_topnews_board_slug_from_path(path: &str) -> Option<&'static str> {
    let mut segs = path.split('/').filter(|s| !s.is_empty());
    let first = segs.next()?.to_ascii_lowercase();
    let second = segs.next().map(|s| s.to_ascii_lowercase());

    match first.as_str() {
        "denizen" => match second.as_deref()? {
            "good-books" => Some("good-books"),
            "open-source-ai" => Some("open-source-ai"),
            "cool-hardware" => Some("cool-hardware"),
            "nature" => Some("nature"),
            "health-and-fitness" | "longevity" | "lo-fi-music" => Some("health-and-fitness"),
            "ai-agriculture" => Some("ai-agriculture"),
            "online-courses" => Some("online-courses"),
            "travel-destinations" | "ai-hollywood" => Some("travel-destinations"),
            _ => None,
        },
        "degen" => match second.as_deref()? {
            "dark-ai" => Some("dark-ai"),
            "robotics" => Some("robotics"),
            "cyberhacks" => Some("cyberhacks"),
            "psychedelia" | "psychedelics" => Some("psychedelia"),
            "gangsta-rap" => Some("gangsta-rap"),
            "politics" => Some("politics"),
            "sportsbetting" => Some("sportsbetting"),
            "degen" | "item" | "headline" => Some("degen"),
            _ => None,
        },
        "ai" => Some("ai"),
        "crypto" => Some("crypto"),
        "memecoins" => Some("memecoins"),
        "podcasts" | "depin" => Some("podcasts"),
        "nft" => Some("nft"),
        "desci" => Some("desci"),
        "film" => Some("film"),
        "gaming" => Some("gaming"),
        "awesome-news" => Some("awesome-news"),
        "a-rich-mans-news" => Some("a-rich-mans-news"),
        "brutal-news" => Some("brutal-news"),
        "ai-hollywood" => Some("travel-destinations"),
        "longevity" => Some("health-and-fitness"),
        _ => None,
    }
}

fn validate_pool_scope(witness: &TallyWitness) -> Result<(), TallyError> {
    check_single_line("pool_topic_type", &witness.pool_topic_type)?;
    check_single_line("pool_topic_key", &witness.pool_topic_key)?;
    if witness.pool_topic_key.is_empty() || witness.pool_topic_key.trim() != witness.pool_topic_key {
        return Err(TallyError::PoolScopeMismatch(
            "pool_topic_key must be non-empty and trimmed".to_string(),
        ));
    }

    match witness.pool_topic_type.as_str() {
        "topic" => {}
        "domain" => {
            let lower = witness.pool_topic_key.to_ascii_lowercase();
            let apex = strip_www(&lower);
            if lower != witness.pool_topic_key
                || apex != lower
                || apex.is_empty()
                || apex.contains('/')
                || apex.contains(':')
                || apex.contains('@')
                || apex.chars().any(|c| c.is_whitespace())
            {
                return Err(TallyError::PoolScopeMismatch(
                    "domain pool_topic_key must be a lowercase apex hostname".to_string(),
                ));
            }
        }
        "board" => {
            if witness.pool_topic_key.to_ascii_lowercase() != witness.pool_topic_key {
                return Err(TallyError::PoolScopeMismatch(
                    "board pool_topic_key must be lowercase".to_string(),
                ));
            }
            let Some(slug) = witness.pool_topic_key.strip_prefix("topnews:") else {
                return Err(TallyError::PoolScopeMismatch(
                    "board pool_topic_key must start with topnews:".to_string(),
                ));
            };
            if !is_canonical_topnews_board_slug(slug) {
                return Err(TallyError::PoolScopeMismatch(format!(
                    "unknown TopNews board slug: {}",
                    slug
                )));
            }
        }
        _ => {
            return Err(TallyError::PoolScopeMismatch(format!(
                "unsupported pool_topic_type: {}",
                witness.pool_topic_type
            )));
        }
    }

    let expected_hash = compute_pool_topic_hash(&witness.pool_topic_type, &witness.pool_topic_key);
    if expected_hash != witness.pool_topic_hash {
        return Err(TallyError::PoolScopeMismatch(
            "pool_topic_hash does not match pool_topic_type:pool_topic_key".to_string(),
        ));
    }
    Ok(())
}

fn comment_matches_pool_scope(
    c: &SignedCommentV1,
    topic_type: &str,
    topic_key: &str,
) -> Result<(), TallyError> {
    let matched = match topic_type {
        "topic" => c.target_hash == topic_key || c.target.id == topic_key,
        "domain" => {
            let apex = strip_www(topic_key);
            if c.target.target_type == "domain" {
                let cand = c.target.id.trim().to_ascii_lowercase();
                host_matches_domain(&cand, apex)
            } else if c.target.target_type == "url" {
                parse_http_url_host_and_path(&c.target.id)
                    .map(|(host, path, _has_non_default_port)| {
                        if !host_matches_domain(&host, apex) {
                            return false;
                        }
                        // Prevent TopNews board URLs from double-counting inside `domain:topnews.network` / `domain:toptop.network`
                        let norm_host = strip_www(&host);
                        if (apex == "topnews.network" || apex == "toptop.network")
                            && (norm_host == "topnews.network" || norm_host == "toptop.network")
                            && resolve_topnews_board_slug_from_path(path).is_some()
                        {
                            return false;
                        }
                        true
                    })
                    .unwrap_or(false)
            } else {
                false
            }
        }
        "board" => {
            let Some(expected_slug) = topic_key.strip_prefix("topnews:") else {
                return Err(TallyError::PoolScopeMismatch(c.comment_id.clone()));
            };
            if c.target.target_type != "url" {
                false
            } else if let Some((host, path, has_non_default_port)) =
                parse_http_url_host_and_path(&c.target.id)
            {
                let apex = strip_www(&host);
                !has_non_default_port
                    && (apex == "topnews.network" || apex == "toptop.network")
                    && resolve_topnews_board_slug_from_path(path) == Some(expected_slug)
            } else {
                false
            }
        }
        _ => false,
    };

    if !matched {
        return Err(TallyError::PoolScopeMismatch(c.comment_id.clone()));
    }
    Ok(())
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
    if value.chars().any(|c| {
        let code = c as u32;
        code <= 0x1F
            || code == 0x7F
            || (0x80..=0x9F).contains(&code)
            || code == 0x2028
            || code == 0x2029
            || (0x202A..=0x202E).contains(&code)
            || (0x2066..=0x2069).contains(&code)
    }) {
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

fn push_json_escaped(out: &mut String, s: &str) {
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\x08' => out.push_str("\\b"),
            '\x0c' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                out.push_str(&format!("\\u{:04x}", c as u32));
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

/// Reconstructs the canonical deep-key-sorted JSON representation of a signed v1 comment
/// matching `@commentzrus/protocol-sdk`'s `canonicalJson(signedComment)` byte-for-byte.
/// Every serialized field is locked by the author's Ed25519 signature (with fixed
/// `body_format = "plain_text"`), blocking vote theft and delete/downvote evasion (C-V4-08).
pub fn canonical_comment_json(c: &SignedCommentV1) -> String {
    let mut out = String::with_capacity(256 + c.body.len() + c.target.id.len());
    out.push_str("{\"author\":");
    push_json_escaped(&mut out, &c.author);
    out.push_str(",\"body\":");
    push_json_escaped(&mut out, &c.body);
    out.push_str(",\"body_format\":\"plain_text\",\"client\":");
    push_json_escaped(&mut out, &c.client);
    out.push_str(",\"created_at\":");
    push_json_escaped(&mut out, &c.created_at);
    out.push_str(",\"nonce\":");
    push_json_escaped(&mut out, &c.nonce);
    out.push_str(",\"parent\":");
    match &c.parent {
        Some(p) => push_json_escaped(&mut out, p),
        None => out.push_str("null"),
    }
    out.push_str(",\"protocol\":");
    push_json_escaped(&mut out, &c.protocol);
    out.push_str(",\"schema\":");
    push_json_escaped(&mut out, &c.schema);
    out.push_str(",\"signature\":");
    push_json_escaped(&mut out, &c.signature);
    out.push_str(",\"target\":{\"id\":");
    push_json_escaped(&mut out, &c.target.id);
    out.push_str(",\"type\":");
    push_json_escaped(&mut out, &c.target.target_type);
    out.push_str("},\"target_hash\":");
    push_json_escaped(&mut out, &c.target_hash);
    out.push('}');
    out
}

/// Deterministic content-addressed Comment ID: `sha256(canonical_comment_json(c))`.
pub fn compute_comment_id(c: &SignedCommentV1) -> String {
    sha256_hex(&canonical_comment_json(c))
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
    let pk_bytes = verify_ed25519(&msg, &c.signature, &c.author)?;

    // C-V4-08: Cryptographically bind `comment_id` to `sha256(canonical_comment_json(c))` so a
    // malicious witness builder can never steal another comment's votes or evade deletes/downvotes.
    let expected_comment_id = compute_comment_id(c);
    if !is_content_addressed_comment_id(&c.comment_id) || c.comment_id != expected_comment_id {
        return Err(TallyError::CommentIdMismatch(c.comment_id.clone()));
    }
    Ok(pk_bytes)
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

pub fn verify_evm_binding(
    b: &SignedEvmBindingV1,
) -> Result<([u8; 32], ParsedUtcTimestamp), TallyError> {
    check_single_line("solana_wallet", &b.solana_wallet)?;
    check_single_line("created_at", &b.created_at)?;
    check_single_line("nonce", &b.nonce)?;
    check_single_line("signature", &b.signature)?;
    check_single_line("evm_signature", &b.evm_signature)?;
    if b.nonce.is_empty() {
        return Err(TallyError::InvalidField("empty evm_binding nonce".to_string()));
    }
    let created_ts = parse_rfc3339_utc(&b.created_at)?;
    let msg = format!(
        "{}\n{}\n{}\n{}\n{}",
        EVM_LINK_SIG_DOMAIN,
        b.solana_wallet,
        format_evm_hex(&b.evm_address),
        b.created_at,
        b.nonce
    );
    let sol_bytes = verify_ed25519(&msg, &b.signature, &b.solana_wallet)?;
    if b.evm_address == [0u8; 20] {
        if !b.evm_signature.is_empty() {
            return Err(TallyError::InvalidField(
                "zero-address unbind must not carry an evm_signature".to_string(),
            ));
        }
    } else if !evm_sig::verify_eip191_signature(msg.as_bytes(), &b.evm_signature, &b.evm_address) {
        return Err(TallyError::InvalidSignature(b.evm_signature.clone()));
    }
    Ok((sol_bytes, created_ts))
}

pub fn verify_session_delegation(
    d: &SignedSessionDelegationV1,
) -> Result<([u8; 32], [u8; 32], ParsedUtcTimestamp), TallyError> {
    check_single_line("owner_wallet", &d.owner_wallet)?;
    check_single_line("session_pubkey", &d.session_pubkey)?;
    check_single_line("expires_at", &d.expires_at)?;
    check_single_line("signature", &d.signature)?;
    check_single_line("session_signature", &d.session_signature)?;
    if d.owner_wallet == d.session_pubkey {
        return Err(TallyError::InvalidField(
            "self-delegation is forbidden".to_string(),
        ));
    }
    let expires_ts = parse_rfc3339_utc(&d.expires_at)?;
    let owner_msg = format!(
        "{}\n{}\n{}\n{}",
        SESSION_DELEGATE_SIG_DOMAIN, d.owner_wallet, d.session_pubkey, d.expires_at
    );
    let owner_bytes = verify_ed25519(&owner_msg, &d.signature, &d.owner_wallet)?;
    let ack_msg = format!(
        "{}\n{}\n{}\n{}",
        SESSION_DELEGATE_ACK_SIG_DOMAIN, d.owner_wallet, d.session_pubkey, d.expires_at
    );
    let session_bytes = verify_ed25519(&ack_msg, &d.session_signature, &d.session_pubkey)?;
    if owner_bytes == session_bytes {
        return Err(TallyError::InvalidField(
            "self-delegation is forbidden".to_string(),
        ));
    }
    Ok((owner_bytes, session_bytes, expires_ts))
}

/// Core deterministic ZK tally function:
/// - Validates Gregorian `epoch_date` and enforces the exact `08:00 UTC` PST daily window
///   `[epoch_date T08:00:00Z, (epoch_date + 1) T08:00:00Z)`
/// - Verifies `pool_topic_hash == sha256("comment-protocol:pool:v1:{pool_topic_type}:{pool_topic_key}")`
///   and constrains EVERY comment's `target` to belong to that pool scope
/// - Strictly verifies every Ed25519 comment, vote, delete, EVM binding, and session delegation signature
/// - Verifies `sha256("{target_type}:{target_id}") == target_hash` and RFC-3339 UTC `created_at`
/// - Maps verified delegated session keys -> canonical `owner_wallet` (crediting payouts to owners,
///   blocking cross-key self-votes, and deduplicating multi-session votes per owner)
/// - Rejects duplicate `comment_id` AND duplicate `(author, signature)` (blocking signature cloning)
/// - Uniformly deduplicates `comments`+`forced_comments`, `votes`+`forced_votes`, `deletes`,
///   `session_delegations`, and `evm_bindings` before hashing length-prefixed `commitment_leaves`
/// - Enforces exact `unique(voter_owner, comment_id)` deduplication with deterministic tie-breaking on
///   `(parsed_created_at, nonce, value, signature)`
/// - Uses checked arithmetic throughout and ranks Top 30 by `(score DESC, comment_count DESC, wallet ASC)`
pub fn compute_verified_top30(witness: &TallyWitness) -> Result<TallyPublicValues, TallyError> {
    let epoch_num =
        journal::parse_epoch_yyyymmdd(&witness.epoch_date).map_err(TallyError::InvalidEpoch)?;
    let (window_start, window_end) = epoch_window_bounds(epoch_num)?;
    validate_pool_scope(witness)?;

    let mut commitment_leaves: Vec<[u8; 32]> = Vec::new();

    // 1. Verify all dual-signed EVM payout bindings (H-V4-28), commit every unique binding into
    //    `commitment_leaves`, and resolve the latest binding per wallet deterministically by
    //    `(created_ts, nonce, evm_address, signature, evm_signature)` independent of witness order.
    let mut seen_binding_leaves: BTreeSet<(&str, [u8; 20], &str, &str, &str, &str)> = BTreeSet::new();
    let mut latest_evm_by_wallet: BTreeMap<
        &str,
        (ParsedUtcTimestamp, &str, [u8; 20], &str, &str),
    > = BTreeMap::new();
    for binding in &witness.evm_bindings {
        let (_sol_bytes, created_ts) = verify_evm_binding(binding)?;
        if created_ts >= window_end {
            return Err(TallyError::TimestampOutOfEpoch(
                binding.solana_wallet.clone(),
            ));
        }
        if seen_binding_leaves.insert((
            binding.solana_wallet.as_str(),
            binding.evm_address,
            binding.created_at.as_str(),
            binding.nonce.as_str(),
            binding.signature.as_str(),
            binding.evm_signature.as_str(),
        )) {
            commitment_leaves.push(leaf_hash_len_prefixed(
                b"evm_binding",
                &[
                    binding.solana_wallet.as_bytes(),
                    &binding.evm_address,
                    binding.created_at.as_bytes(),
                    binding.nonce.as_bytes(),
                    binding.signature.as_bytes(),
                    binding.evm_signature.as_bytes(),
                ],
            ));
        }
        let cand = (
            created_ts,
            binding.nonce.as_str(),
            binding.evm_address,
            binding.signature.as_str(),
            binding.evm_signature.as_str(),
        );
        match latest_evm_by_wallet.get(binding.solana_wallet.as_str()) {
            Some(&prev) if cand <= prev => {}
            _ => {
                latest_evm_by_wallet.insert(binding.solana_wallet.as_str(), cand);
            }
        }
    }

    // 1b. Verify mutually signed delegated session key certificates
    //     (`COMMENT_PROTOCOL_DELEGATE_V1` + `COMMENT_PROTOCOL_DELEGATE_ACK_V1`).
    let mut seen_delegation_leaves: BTreeSet<(&str, &str, &str, &str, &str)> = BTreeSet::new();
    let mut verified_delegations: BTreeMap<&str, (&str, [u8; 32], ParsedUtcTimestamp)> =
        BTreeMap::new();
    let mut delegation_owners: BTreeSet<&str> = BTreeSet::new();
    let mut delegation_owner_bytes: BTreeSet<[u8; 32]> = BTreeSet::new();
    let mut delegation_session_bytes: BTreeSet<[u8; 32]> = BTreeSet::new();
    for deleg in &witness.session_delegations {
        let (owner_bytes, session_bytes, expires_ts) = verify_session_delegation(deleg)?;
        delegation_owners.insert(deleg.owner_wallet.as_str());
        delegation_owner_bytes.insert(owner_bytes);
        delegation_session_bytes.insert(session_bytes);
        if seen_delegation_leaves.insert((
            deleg.owner_wallet.as_str(),
            deleg.session_pubkey.as_str(),
            deleg.expires_at.as_str(),
            deleg.signature.as_str(),
            deleg.session_signature.as_str(),
        )) {
            commitment_leaves.push(leaf_hash_len_prefixed(
                b"session_delegation",
                &[
                    deleg.owner_wallet.as_bytes(),
                    deleg.session_pubkey.as_bytes(),
                    deleg.expires_at.as_bytes(),
                    deleg.signature.as_bytes(),
                    deleg.session_signature.as_bytes(),
                ],
            ));
        }
        match verified_delegations.get_mut(deleg.session_pubkey.as_str()) {
            Some(existing) => {
                if existing.0 != deleg.owner_wallet.as_str() {
                    return Err(TallyError::InvalidField(
                        "conflicting session_pubkey delegation".to_string(),
                    ));
                }
                if expires_ts > existing.2 {
                    existing.2 = expires_ts;
                }
            }
            None => {
                verified_delegations.insert(
                    deleg.session_pubkey.as_str(),
                    (deleg.owner_wallet.as_str(), owner_bytes, expires_ts),
                );
            }
        }
    }
    // Forbid transitive delegation chains (`A -> B` and `B -> C`) or cycles (`A -> B -> A`).
    for session_pk in verified_delegations.keys() {
        if delegation_owners.contains(session_pk) {
            return Err(TallyError::InvalidField(
                "transitive session delegation chains are forbidden".to_string(),
            ));
        }
    }
    if !delegation_owner_bytes.is_disjoint(&delegation_session_bytes) {
        return Err(TallyError::InvalidField(
            "transitive session delegation chains are forbidden".to_string(),
        ));
    }

    fn resolve_delegated_owner<'a>(
        verified_delegations: &BTreeMap<&'a str, (&'a str, [u8; 32], ParsedUtcTimestamp)>,
        signer: &'a str,
        signer_bytes: [u8; 32],
        action_ts: ParsedUtcTimestamp,
    ) -> Option<(&'a str, [u8; 32])> {
        if let Some(&(owner_wallet, owner_bytes, expires_ts)) = verified_delegations.get(signer) {
            if action_ts <= expires_ts {
                return Some((owner_wallet, owner_bytes));
            }
            // M-V4-30: Never fall back to an independent identity when a known delegated
            // session key acts after `expires_at` (prevents double-voting and self-voting).
            return None;
        }
        Some((signer, signer_bytes))
    }

    // 2. Verify and uniformly deduplicate `comments` + `forced_comments`.
    //    Enforce exact 08:00 UTC epoch window, target pool scope, and reject duplicate IDs/signatures.
    //    Value tuple: (comment, canonical_owner_wallet, canonical_owner_bytes).
    let mut comments_by_id: BTreeMap<&str, (&SignedCommentV1, &str, [u8; 32])> = BTreeMap::new();
    let mut seen_all_comments: BTreeMap<&str, &SignedCommentV1> = BTreeMap::new();
    let mut seen_comment_sigs: BTreeSet<(&str, &str)> = BTreeSet::new();

    for c in &witness.comments {
        let author_bytes = verify_comment(c)?;
        let ts = parse_rfc3339_utc(&c.created_at)?;
        if ts < window_start || ts >= window_end {
            return Err(TallyError::TimestampOutOfEpoch(c.comment_id.clone()));
        }
        comment_matches_pool_scope(c, &witness.pool_topic_type, &witness.pool_topic_key)?;
        if seen_all_comments.contains_key(c.comment_id.as_str()) {
            return Err(TallyError::DuplicateCommentId(c.comment_id.clone()));
        }
        if !seen_comment_sigs.insert((c.author.as_str(), c.signature.as_str())) {
            return Err(TallyError::DuplicateCommentSignature(c.comment_id.clone()));
        }
        seen_all_comments.insert(c.comment_id.as_str(), c);
        let Some((owner_wallet, owner_bytes)) =
            resolve_delegated_owner(&verified_delegations, c.author.as_str(), author_bytes, ts)
        else {
            continue;
        };
        comments_by_id.insert(c.comment_id.as_str(), (c, owner_wallet, owner_bytes));
    }

    for c in &witness.forced_comments {
        let author_bytes = verify_comment(c)?;
        let ts = parse_rfc3339_utc(&c.created_at)?;
        if ts < window_start || ts >= window_end {
            return Err(TallyError::TimestampOutOfEpoch(c.comment_id.clone()));
        }
        comment_matches_pool_scope(c, &witness.pool_topic_type, &witness.pool_topic_key)?;
        if let Some(&existing) = seen_all_comments.get(c.comment_id.as_str()) {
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
        seen_all_comments.insert(c.comment_id.as_str(), c);
        let Some((owner_wallet, owner_bytes)) =
            resolve_delegated_owner(&verified_delegations, c.author.as_str(), author_bytes, ts)
        else {
            continue;
        };
        comments_by_id.insert(c.comment_id.as_str(), (c, owner_wallet, owner_bytes));
    }

    // Emit one canonical length-prefixed leaf per uniformly deduplicated comment.
    for c in seen_all_comments.values() {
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

    // 3. Verify and uniformly deduplicate author deletes (bounded strictly to `< window_end`).
    let mut deleted_ids: BTreeSet<&str> = BTreeSet::new();
    let mut seen_deletes: BTreeSet<(&str, &str, &str, &str, &str)> = BTreeSet::new();
    for d in &witness.deletes {
        let deleter_bytes = verify_delete(d)?;
        let ts = parse_rfc3339_utc(&d.created_at)?;
        if ts >= window_end {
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
        let Some((deleter_owner, _)) =
            resolve_delegated_owner(&verified_delegations, d.author.as_str(), deleter_bytes, ts)
        else {
            continue;
        };
        if let Some((target, target_owner, _)) = comments_by_id.get(d.comment_id.as_str()) {
            if (*target_owner == deleter_owner || target.author == d.author)
                && target.cid_hash == d.comment_cid_hash
            {
                deleted_ids.insert(d.comment_id.as_str());
            }
        }
    }

    // 4. Verify and uniformly deduplicate `votes` + `forced_votes` (bounded strictly to `< window_end`).
    //    Resolve unique `(voter_owner, comment_id)` deterministically on `(parsed_ts, nonce, value, signature)`.
    let mut seen_votes: BTreeSet<(&str, &str, &str, i8, &str, &str, &str)> = BTreeSet::new();
    let mut latest_votes: BTreeMap<(&str, &str), (ParsedUtcTimestamp, &SignedVoteV1)> =
        BTreeMap::new();
    for v in witness.votes.iter().chain(witness.forced_votes.iter()) {
        let voter_bytes = verify_vote(v)?;
        let v_ts = parse_rfc3339_utc(&v.created_at)?;
        if v_ts >= window_end {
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
        let Some((target, target_owner, _)) = comments_by_id.get(v.comment_id.as_str()) else {
            continue;
        };
        if target.cid_hash != v.comment_cid_hash {
            continue;
        }
        let Some((voter_owner, _)) =
            resolve_delegated_owner(&verified_delegations, v.voter.as_str(), voter_bytes, v_ts)
        else {
            continue;
        };
        if voter_owner == *target_owner || v.voter == target.author {
            continue;
        }
        let key = (voter_owner, v.comment_id.as_str());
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
    for (id, (_c, owner_wallet, owner_bytes)) in &comments_by_id {
        let Some(&sc) = score_by_comment.get(id) else {
            continue;
        };
        if sc <= 0 {
            continue;
        }
        let entry = by_author
            .entry(*owner_wallet)
            .or_insert((*owner_bytes, 0, 0));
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

    // H-V4-28: Enforce cross-wallet `evm_address` uniqueness strictly across the final Top-30
    // in canonical rank order `(score DESC, comment_count DESC, wallet ASC)`.
    let mut used_top30_evm_addrs: BTreeSet<[u8; 20]> = BTreeSet::new();
    let winners = ranked
        .into_iter()
        .enumerate()
        .map(|(idx, (w, bytes, sc, cnt))| {
            let candidate_evm = latest_evm_by_wallet
                .get(w)
                .map(|entry| entry.2)
                .unwrap_or([0u8; 20]);
            let evm_address = if candidate_evm != [0u8; 20]
                && used_top30_evm_addrs.insert(candidate_evm)
            {
                candidate_evm
            } else {
                [0u8; 20]
            };
            RankedWinner {
                rank: (idx + 1) as u8,
                wallet: w.to_string(),
                wallet_bytes: bytes,
                evm_address,
                score: sc,
                comment_count: cnt,
            }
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

    fn make_comment_on(
        sk: &SigningKey,
        id: &str,
        body: &str,
        created_at: &str,
        target_type: &str,
        target_id: &str,
    ) -> SignedCommentV1 {
        let author = pk_b58(sk);
        let target_hash = sha256_hex(&format!("{}:{}", target_type, target_id));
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
        let mut comment = SignedCommentV1 {
            comment_id: String::new(),
            cid,
            cid_hash,
            protocol: "comment-protocol".to_string(),
            schema: "comment.v1".to_string(),
            author,
            target: CommentTarget {
                target_type: target_type.to_string(),
                id: target_id.to_string(),
            },
            target_hash,
            parent: None,
            body: body.to_string(),
            created_at: created_at.to_string(),
            nonce,
            client,
            signature: sig,
        };
        comment.comment_id = compute_comment_id(&comment);
        comment
    }

    fn make_comment_at(sk: &SigningKey, id: &str, body: &str, created_at: &str) -> SignedCommentV1 {
        make_comment_on(sk, id, body, created_at, "url", "https://example.com/article")
    }

    fn make_comment(sk: &SigningKey, id: &str, body: &str) -> SignedCommentV1 {
        make_comment_at(sk, id, body, "2026-12-14T08:00:00.000Z")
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

    fn make_delete_at(sk: &SigningKey, c: &SignedCommentV1, ts: &str) -> SignedDeleteV1 {
        let author = pk_b58(sk);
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

    fn make_delete(sk: &SigningKey, c: &SignedCommentV1) -> SignedDeleteV1 {
        make_delete_at(sk, c, "2026-12-14T09:00:00.000Z")
    }

    fn evm_priv(seed: u8) -> [u8; 32] {
        let mut key = [0u8; 32];
        key[31] = seed.max(1);
        key[0] = seed.wrapping_mul(37).max(1);
        key
    }

    fn make_evm_binding_at(
        sk: &SigningKey,
        evm_privkey: &[u8; 32],
        created_at: &str,
        nonce: &str,
    ) -> SignedEvmBindingV1 {
        let solana_wallet = pk_b58(sk);
        let evm_address = evm_sig::test_evm_address_from_privkey(evm_privkey);
        let msg = format!(
            "{}\n{}\n{}\n{}\n{}",
            EVM_LINK_SIG_DOMAIN,
            solana_wallet,
            format_evm_hex(&evm_address),
            created_at,
            nonce
        );
        let sig = bs58::encode(sk.sign(msg.as_bytes()).to_bytes()).into_string();
        let evm_signature = evm_sig::test_sign_eip191(evm_privkey, msg.as_bytes());
        SignedEvmBindingV1 {
            solana_wallet,
            evm_address,
            created_at: created_at.to_string(),
            nonce: nonce.to_string(),
            signature: sig,
            evm_signature,
        }
    }

    fn make_evm_unbind_at(
        sk: &SigningKey,
        created_at: &str,
        nonce: &str,
    ) -> SignedEvmBindingV1 {
        let solana_wallet = pk_b58(sk);
        let evm_address = [0u8; 20];
        let msg = format!(
            "{}\n{}\n{}\n{}\n{}",
            EVM_LINK_SIG_DOMAIN,
            solana_wallet,
            format_evm_hex(&evm_address),
            created_at,
            nonce
        );
        let sig = bs58::encode(sk.sign(msg.as_bytes()).to_bytes()).into_string();
        SignedEvmBindingV1 {
            solana_wallet,
            evm_address,
            created_at: created_at.to_string(),
            nonce: nonce.to_string(),
            signature: sig,
            evm_signature: String::new(),
        }
    }

    fn make_evm_binding(sk: &SigningKey, evm_privkey: &[u8; 32]) -> SignedEvmBindingV1 {
        make_evm_binding_at(sk, evm_privkey, "2026-12-14T08:00:00.000Z", "evm-bind-1")
    }

    fn make_session_delegation(
        owner: &SigningKey,
        session: &SigningKey,
        expires_at: &str,
    ) -> SignedSessionDelegationV1 {
        let owner_wallet = pk_b58(owner);
        let session_pubkey = pk_b58(session);
        let owner_msg = format!(
            "{}\n{}\n{}\n{}",
            SESSION_DELEGATE_SIG_DOMAIN, owner_wallet, session_pubkey, expires_at
        );
        let sig = bs58::encode(owner.sign(owner_msg.as_bytes()).to_bytes()).into_string();
        let ack_msg = format!(
            "{}\n{}\n{}\n{}",
            SESSION_DELEGATE_ACK_SIG_DOMAIN, owner_wallet, session_pubkey, expires_at
        );
        let session_sig = bs58::encode(session.sign(ack_msg.as_bytes()).to_bytes()).into_string();
        SignedSessionDelegationV1 {
            owner_wallet,
            session_pubkey,
            expires_at: expires_at.to_string(),
            signature: sig,
            session_signature: session_sig,
        }
    }

    fn witness_for(
        epoch_date: &str,
        topic_type: &str,
        topic_key: &str,
        comments: Vec<SignedCommentV1>,
        votes: Vec<SignedVoteV1>,
        deletes: Vec<SignedDeleteV1>,
    ) -> TallyWitness {
        TallyWitness {
            epoch_date: epoch_date.to_string(),
            pool_topic_type: topic_type.to_string(),
            pool_topic_key: topic_key.to_string(),
            pool_topic_hash: compute_pool_topic_hash(topic_type, topic_key),
            evm_bindings: vec![],
            session_delegations: vec![],
            comments,
            votes,
            deletes,
            forced_comments: vec![],
            forced_votes: vec![],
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

        let mut witness = witness_for(
            "2026-12-14",
            "domain",
            "example.com",
            vec![c1.clone(), c2.clone(), c3.clone()],
            vec![
                make_vote(&v1, &c2, 1, "2026-12-14T08:01:00.000Z", "v1"),
                make_vote(&v1, &c2, 1, "2026-12-14T08:02:00.000Z", "v1-dup"),
                make_vote(&v2, &c2, 1, "2026-12-14T08:03:00.000Z", "v2"),
                make_vote(&a1, &c1, 1, "2026-12-14T08:04:00.000Z", "v-self"),
            ],
            vec![make_delete(&a3, &c3)],
        );
        let a2_eth_priv = evm_priv(2);
        let a2_eth_addr = evm_sig::test_evm_address_from_privkey(&a2_eth_priv);
        witness.evm_bindings = vec![make_evm_binding(&a2, &a2_eth_priv)];

        let out = compute_verified_top30(&witness).expect("tally must verify");
        assert_ne!(out.daily_vote_root, [0u8; 32]);
        assert_eq!(out.winners.len(), 2);
        assert_eq!(out.winners[0].wallet, pk_b58(&a2));
        assert_eq!(out.winners[0].evm_address, a2_eth_addr);
        assert_eq!(out.winners[0].score, 3);
        assert_eq!(out.winners[1].wallet, pk_b58(&a1));
        assert_eq!(out.winners[1].score, 1);

        let encoded = journal::encode_journal(&out).expect("journal encode");
        assert_eq!(encoded.len(), journal::JOURNAL_TOTAL_LEN);
        let decoded = journal::decode_journal(&encoded).expect("journal decode");
        assert_eq!(decoded.epoch_yyyymmdd, 20261214);
        assert_eq!(decoded.daily_vote_root, out.daily_vote_root);
        assert_eq!(decoded.winners[0].evm_address, a2_eth_addr);
    }

    #[test]
    fn rejects_invalid_epoch_duplicate_comment_and_forged_evm_binding() {
        let a1 = kp(1);
        let c1 = make_comment(&a1, "cmt_1", "hello");

        // 1. Invalid far-future / malformed Gregorian epoch
        let bad_epoch = witness_for("9999-99-99", "domain", "example.com", vec![c1.clone()], vec![], vec![]);
        assert!(matches!(
            compute_verified_top30(&bad_epoch),
            Err(TallyError::InvalidEpoch(_))
        ));

        // 2. Duplicate comment_id must fail
        let dup_comment = witness_for(
            "2026-12-14",
            "domain",
            "example.com",
            vec![c1.clone(), c1.clone()],
            vec![],
            vec![],
        );
        assert!(matches!(
            compute_verified_top30(&dup_comment),
            Err(TallyError::DuplicateCommentId(_))
        ));

        // 3. Forged EVM address binding (prover swaps evm_address after signature)
        let mut forged_bind = make_evm_binding(&a1, &evm_priv(11));
        forged_bind.evm_address = [0x99u8; 20];
        let mut bad_bind = witness_for("2026-12-14", "domain", "example.com", vec![c1], vec![], vec![]);
        bad_bind.evm_bindings = vec![forged_bind];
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
        let mut bad_vote = make_vote(&v1, &c1, 1, "2026-12-14T08:01:00.000Z", "v1");
        bad_vote.value = -1;

        let witness = witness_for("2026-12-14", "domain", "example.com", vec![c1], vec![bad_vote], vec![]);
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
            "2026-12-21T08:00:00.000Z",
        );
        let c_forced = make_comment_at(
            &a2,
            &sha256_hex("canonical-forced"),
            "censored comment forced on L1",
            "2026-12-21T08:10:00.000Z",
        );
        assert!(is_content_addressed_comment_id(&c1.comment_id));
        assert!(is_content_addressed_comment_id(&c_forced.comment_id));

        let fv1 = make_vote(&v1, &c_forced, 1, "2026-12-21T09:00:00.000Z", "fv1");
        let fv2 = make_vote(&v2, &c_forced, 1, "2026-12-22T07:59:59.000Z", "fv2");

        let mut witness = witness_for(
            "2026-12-21",
            "domain",
            "example.com",
            vec![c1.clone()],
            vec![fv1.clone()],
            vec![],
        );
        // Include duplicate of c1 + brand-new forced comment c_forced, and duplicate vote fv1
        witness.forced_comments = vec![c1.clone(), c_forced.clone()];
        witness.forced_votes = vec![fv1.clone(), fv2.clone()];

        let out = compute_verified_top30(&witness).expect("forced tally must succeed");
        assert_eq!(out.winners.len(), 2);
        assert_eq!(out.winners[0].wallet, pk_b58(&a2));
        assert_eq!(out.winners[0].score, 3); // 1 base + 2 upvotes
        assert_eq!(out.winners[1].wallet, pk_b58(&a1));
        assert_eq!(out.winners[1].score, 1);

        // Uniform deduplication invariant: placing all items in comments/votes produces the EXACT same root
        let canonical_witness = witness_for(
            "2026-12-21",
            "domain",
            "example.com",
            vec![c1, c_forced],
            vec![fv1, fv2],
            vec![],
        );
        let canonical_out = compute_verified_top30(&canonical_witness).expect("canonical tally");
        assert_eq!(out.daily_vote_root, canonical_out.daily_vote_root);
        assert_eq!(out.winners, canonical_out.winners);
    }

    #[test]
    fn crit2_rejects_cloned_signature_with_fabricated_comment_id() {
        let attacker = kp(7);
        let original = make_comment(&attacker, "cmt_real", "one signature");
        let mut cloned = original.clone();
        cloned.comment_id = sha256_hex("cmt_fake_clone_2");
        cloned.cid = "QmFakeCloneCid000000000000000000000000000002".to_string();
        cloned.cid_hash = sha256_hex(&cloned.cid);

        // C-V4-08: Fabricated comment_id not matching sha256(canonical_comment_json) is rejected immediately!
        let witness = witness_for(
            "2026-12-14",
            "domain",
            "example.com",
            vec![original.clone(), cloned.clone()],
            vec![],
            vec![],
        );
        assert!(matches!(
            compute_verified_top30(&witness),
            Err(TallyError::CommentIdMismatch(_))
        ));

        // Same attack split across `comments` and `forced_comments` MUST also fail
        let mut split_witness = witness_for(
            "2026-12-14",
            "domain",
            "example.com",
            vec![original],
            vec![],
            vec![],
        );
        split_witness.forced_comments = vec![cloned];
        assert!(matches!(
            compute_verified_top30(&split_witness),
            Err(TallyError::CommentIdMismatch(_))
        ));
    }

    #[test]
    fn high8_rejects_target_hash_mismatch_and_invalid_or_out_of_epoch_timestamps() {
        let a1 = kp(1);
        let v1 = kp(10);

        // 1. Tampered target.id not matching target_hash MUST fail
        let mut bad_target = make_comment(&a1, "cmt_bad_target", "hello");
        bad_target.target.id = "https://evil.example.com/other".to_string();
        let w_bad_target = witness_for("2026-12-14", "domain", "example.com", vec![bad_target], vec![], vec![]);
        assert!(matches!(
            compute_verified_top30(&w_bad_target),
            Err(TallyError::TargetHashMismatch(_))
        ));

        // 2. Comment from before 08:00 UTC cutoff (07:59:59.999999999Z) MUST fail
        let pre_cutoff = make_comment_at(&a1, "cmt_old", "replay", "2026-12-14T07:59:59.999999999Z");
        let w_old = witness_for("2026-12-14", "domain", "example.com", vec![pre_cutoff], vec![], vec![]);
        assert!(matches!(
            compute_verified_top30(&w_old),
            Err(TallyError::TimestampOutOfEpoch(_))
        ));

        // 3. Non-RFC3339 vote created_at ("z" sort manipulation attack) MUST fail
        let c_ok = make_comment(&a1, "cmt_ok", "valid");
        let bad_ts_vote = make_vote(&v1, &c_ok, 1, "z", "n1");
        let w_bad_ts = witness_for("2026-12-14", "domain", "example.com", vec![c_ok], vec![bad_ts_vote], vec![]);
        assert!(matches!(
            compute_verified_top30(&w_bad_ts),
            Err(TallyError::InvalidTimestamp(_))
        ));

        // 4. Fractional UTC timestamps parse & compare numerically (.5Z > .123Z)
        let t_a = parse_rfc3339_utc("2026-12-14T08:01:00.123Z").unwrap();
        let t_b = parse_rfc3339_utc("2026-12-14T08:01:00.5Z").unwrap();
        assert!(t_b > t_a);
        assert!(parse_rfc3339_utc("2026-12-14T08:01:00+00:00").is_err());
        assert!(parse_rfc3339_utc("2026-12-14t08:01:00z").is_err());
    }

    #[test]
    fn high8_deterministic_vote_tie_breaking_independent_of_input_order() {
        let a1 = kp(1);
        let v1 = kp(10);
        let c1 = make_comment(&a1, "cmt_tie", "content");

        // Same voter, same comment, identical (created_at, nonce), conflicting value (+1 vs -1)
        let up = make_vote(&v1, &c1, 1, "2026-12-14T12:00:00.000Z", "same-nonce");
        let down = make_vote(&v1, &c1, -1, "2026-12-14T12:00:00.000Z", "same-nonce");

        let w1 = witness_for(
            "2026-12-14",
            "domain",
            "example.com",
            vec![c1.clone()],
            vec![up.clone(), down.clone()],
            vec![],
        );
        let w2 = witness_for(
            "2026-12-14",
            "domain",
            "example.com",
            vec![c1],
            vec![down, up],
            vec![],
        );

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

        let eth1 = evm_priv(11);
        let eth2 = evm_priv(22);
        let addr1 = evm_sig::test_evm_address_from_privkey(&eth1);
        let addr2 = evm_sig::test_evm_address_from_privkey(&eth2);

        // Wallet a1 binds addr1 at T1, then updates to addr2 at T2; wallet a2 binds addr1 at T1
        // (must NOT be poisoned, AND resolution must be independent of witness array order!)
        let b_a1_old = make_evm_binding_at(&a1, &eth1, "2026-12-14T08:00:00.000Z", "n1");
        let b_a1_new = make_evm_binding_at(&a1, &eth2, "2026-12-14T09:00:00.000Z", "n2");
        let b_a2 = make_evm_binding_at(&a2, &eth1, "2026-12-14T08:30:00.000Z", "n3");

        let mut w_with_bindings = witness_for(
            "2026-12-14",
            "domain",
            "example.com",
            vec![c1.clone(), c2.clone()],
            vec![],
            vec![],
        );
        // Deliberately place older binding AFTER newer binding to prove order-independence!
        w_with_bindings.evm_bindings = vec![b_a1_new.clone(), b_a1_old.clone(), b_a2.clone()];

        let mut w_reordered = w_with_bindings.clone();
        w_reordered.evm_bindings = vec![b_a2, b_a1_old, b_a1_new];

        let w_without_bindings = witness_for(
            "2026-12-14",
            "domain",
            "example.com",
            vec![c1, c2],
            vec![],
            vec![],
        );

        let out_bound = compute_verified_top30(&w_with_bindings).expect("bound tally");
        let out_reordered = compute_verified_top30(&w_reordered).expect("reordered tally");
        let out_unbound = compute_verified_top30(&w_without_bindings).expect("unbound tally");

        // Order-independent deterministic root & winners
        assert_eq!(out_bound.daily_vote_root, out_reordered.daily_vote_root);
        assert_eq!(out_bound.winners, out_reordered.winners);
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
        assert_eq!(w_a1.evm_address, addr2);
        assert_eq!(w_a2.evm_address, addr1);
    }

    #[test]
    fn c5_enforces_0800_utc_pst_epoch_window_across_midnight_month_and_year_boundaries() {
        let a1 = kp(1);
        let v1 = kp(10);

        // Dec 31 -> Jan 1 year rollover + peak US evening (00:00Z..07:59:59Z next day)
        let c_start = make_comment_at(&a1, "cmt_start", "opening bell", "2026-12-31T08:00:00.000Z");
        let c_evening = make_comment_at(&a1, "cmt_eve", "us evening", "2027-01-01T07:59:59.999999999Z");
        let v_evening = make_vote(&v1, &c_evening, 1, "2027-01-01T07:59:59.999999999Z", "v-eve");

        let w_ok = witness_for(
            "2026-12-31",
            "domain",
            "example.com",
            vec![c_start.clone(), c_evening.clone()],
            vec![v_evening],
            vec![],
        );
        let out = compute_verified_top30(&w_ok).expect("PST day spanning UTC midnight must pass");
        assert_eq!(out.winners[0].score, 3);
        assert_eq!(out.winners[0].comment_count, 2);

        // Exact closing boundary 08:00:00Z next day MUST be rejected for comment, vote, and delete
        let c_after = make_comment_at(&a1, "cmt_after", "too late", "2027-01-01T08:00:00.000Z");
        assert!(matches!(
            compute_verified_top30(&witness_for(
                "2026-12-31",
                "domain",
                "example.com",
                vec![c_after],
                vec![],
                vec![]
            )),
            Err(TallyError::TimestampOutOfEpoch(_))
        ));

        let v_after = make_vote(&v1, &c_start, 1, "2027-01-01T08:00:00.000Z", "v-late");
        assert!(matches!(
            compute_verified_top30(&witness_for(
                "2026-12-31",
                "domain",
                "example.com",
                vec![c_start.clone()],
                vec![v_after],
                vec![]
            )),
            Err(TallyError::TimestampOutOfEpoch(_))
        ));

        let d_after = make_delete_at(&a1, &c_start, "2027-01-01T08:00:00.000Z");
        assert!(matches!(
            compute_verified_top30(&witness_for(
                "2026-12-31",
                "domain",
                "example.com",
                vec![c_start],
                vec![],
                vec![d_after]
            )),
            Err(TallyError::TimestampOutOfEpoch(_))
        ));

        // Leap-year rollover checks
        assert_eq!(next_epoch_yyyymmdd(20280228).unwrap(), 20280229);
        assert_eq!(next_epoch_yyyymmdd(20280229).unwrap(), 20280301);
        assert_eq!(next_epoch_yyyymmdd(20270228).unwrap(), 20270301);
    }

    #[test]
    fn c7_constrains_pool_topic_hash_and_comment_targets_for_domain_topic_and_board() {
        let a1 = kp(1);

        // 1. Tampered pool_topic_hash MUST fail
        let c_ex = make_comment(&a1, "cmt_ex", "ok");
        let mut w_bad_hash = witness_for("2026-12-14", "domain", "example.com", vec![c_ex.clone()], vec![], vec![]);
        w_bad_hash.pool_topic_hash = [0xAAu8; 32];
        assert!(matches!(
            compute_verified_top30(&w_bad_hash),
            Err(TallyError::PoolScopeMismatch(_))
        ));

        // 2. Cross-domain substitution (example.com comment inside nytimes.com pool) MUST fail
        let w_wrong_domain = witness_for("2026-12-14", "domain", "nytimes.com", vec![c_ex], vec![], vec![]);
        assert!(matches!(
            compute_verified_top30(&w_wrong_domain),
            Err(TallyError::PoolScopeMismatch(_))
        ));

        // 3. TopNews board scope accepts canonical + legacy paths and rejects cross-hub / foreign hosts
        let c_degen_canon = make_comment_on(
            &a1,
            "cmt_d1",
            "canon",
            "2026-12-14T10:00:00Z",
            "url",
            "https://topnews.network/degen/degen/item/123",
        );
        let c_degen_legacy = make_comment_on(
            &a1,
            "cmt_d2",
            "legacy",
            "2026-12-14T11:00:00Z",
            "url",
            "https://www.topnews.network/degen/item/456",
        );
        let w_degen_ok = witness_for(
            "2026-12-14",
            "board",
            "topnews:degen",
            vec![c_degen_canon, c_degen_legacy],
            vec![],
            vec![],
        );
        assert_eq!(compute_verified_top30(&w_degen_ok).unwrap().winners[0].comment_count, 2);

        // Cross-hub `/degen/crypto/item/1` MUST fail for BOTH topnews:degen and topnews:crypto
        let c_cross_hub = make_comment_on(
            &a1,
            "cmt_xhub",
            "spoof",
            "2026-12-14T10:00:00Z",
            "url",
            "https://topnews.network/degen/crypto/item/1",
        );
        assert!(matches!(
            compute_verified_top30(&witness_for(
                "2026-12-14",
                "board",
                "topnews:degen",
                vec![c_cross_hub.clone()],
                vec![],
                vec![]
            )),
            Err(TallyError::PoolScopeMismatch(_))
        ));
        assert!(matches!(
            compute_verified_top30(&witness_for(
                "2026-12-14",
                "board",
                "topnews:crypto",
                vec![c_cross_hub],
                vec![],
                vec![]
            )),
            Err(TallyError::PoolScopeMismatch(_))
        ));

        // Foreign host `https://evil.com/crypto/item/1` MUST fail topnews:crypto
        let c_foreign = make_comment_on(
            &a1,
            "cmt_foreign",
            "evil",
            "2026-12-14T10:00:00Z",
            "url",
            "https://evil.com/crypto/item/1",
        );
        assert!(matches!(
            compute_verified_top30(&witness_for(
                "2026-12-14",
                "board",
                "topnews:crypto",
                vec![c_foreign],
                vec![],
                vec![]
            )),
            Err(TallyError::PoolScopeMismatch(_))
        ));

        // Legacy `/depin/` maps to `topnews:podcasts`
        let c_depin = make_comment_on(
            &a1,
            "cmt_depin",
            "podcast",
            "2026-12-14T10:00:00Z",
            "url",
            "https://topnews.network/depin/item/77",
        );
        assert_eq!(
            compute_verified_top30(&witness_for(
                "2026-12-14",
                "board",
                "topnews:podcasts",
                vec![c_depin],
                vec![],
                vec![]
            ))
            .unwrap()
            .winners[0]
                .score,
            1
        );
    }

    #[test]
    fn c4_and_c6_retract_restores_base_score_and_session_delegations_credit_owner_and_block_self_votes() {
        let owner = kp(20);
        let sess_a = kp(21);
        let sess_b = kp(22);
        let voter_owner = kp(30);
        let voter_s1 = kp(31);
        let voter_s2 = kp(32);

        // Author posts via delegated session key `sess_a`
        let c1 = make_comment(&sess_a, "cmt_deleg", "posted with session key");

        // Author tries to self-vote using their owner key AND another delegated session `sess_b` -> BOTH blocked!
        let self_v_owner = make_vote(&owner, &c1, 1, "2026-12-14T09:00:00Z", "sv1");
        let self_v_sess = make_vote(&sess_b, &c1, 1, "2026-12-14T09:01:00Z", "sv2");

        // External voter upvotes via `voter_s1`, then upvotes again via `voter_s2` (deduped to 1!),
        // then retracts (`value = 0`) -> score returns to 1 (not 0!).
        let v_up_1 = make_vote(&voter_s1, &c1, 1, "2026-12-14T09:02:00Z", "v1");
        let v_up_2 = make_vote(&voter_s2, &c1, 1, "2026-12-14T09:03:00Z", "v2");

        let mut w_up = witness_for(
            "2026-12-14",
            "domain",
            "example.com",
            vec![c1.clone()],
            vec![self_v_owner.clone(), self_v_sess.clone(), v_up_1.clone(), v_up_2.clone()],
            vec![],
        );
        let owner_eth = evm_priv(99);
        let owner_eth_addr = evm_sig::test_evm_address_from_privkey(&owner_eth);
        w_up.evm_bindings = vec![make_evm_binding(&owner, &owner_eth)];
        w_up.session_delegations = vec![
            make_session_delegation(&owner, &sess_a, "2026-12-16T00:00:00Z"),
            make_session_delegation(&owner, &sess_b, "2026-12-16T00:00:00Z"),
            make_session_delegation(&voter_owner, &voter_s1, "2026-12-16T00:00:00Z"),
            make_session_delegation(&voter_owner, &voter_s2, "2026-12-16T00:00:00Z"),
        ];

        let out_up = compute_verified_top30(&w_up).expect("delegated tally must verify");
        assert_eq!(out_up.winners.len(), 1);
        // Winner is canonical `owner` (NOT ephemeral `sess_a`), inherits `owner` EVM address,
        // and score is 2 (1 base + 1 deduplicated external upvote; both self-votes blocked!).
        assert_eq!(out_up.winners[0].wallet, pk_b58(&owner));
        assert_eq!(out_up.winners[0].evm_address, owner_eth_addr);
        assert_eq!(out_up.winners[0].score, 2);

        // Now voter retracts (`value = 0`) -> score drops cleanly from 2 back to 1 (comment remains eligible!)
        let v_retract = make_vote(&voter_s2, &c1, 0, "2026-12-14T09:04:00Z", "v3");
        w_up.votes.push(v_retract);
        let out_retract = compute_verified_top30(&w_up).expect("retract tally must verify");
        assert_eq!(out_retract.winners.len(), 1);
        assert_eq!(out_retract.winners[0].score, 1);
    }

    #[test]
    fn cv3_2_rejects_missing_forged_session_sig_self_delegation_and_transitive_chains() {
        let owner = kp(40);
        let victim = kp(41);
        let key_c = kp(42);
        let c_victim = make_comment(&victim, "cmt_victim", "victim comment");

        // (i) Unilateral takeover: attacker signs owner side claiming victim as their session key,
        //     missing or forged session_signature MUST be rejected!
        let mut missing_ack = make_session_delegation(&owner, &victim, "2026-12-16T00:00:00Z");
        missing_ack.session_signature = String::new();
        let mut w_missing = witness_for(
            "2026-12-14",
            "domain",
            "example.com",
            vec![c_victim.clone()],
            vec![],
            vec![],
        );
        w_missing.session_delegations = vec![missing_ack];
        assert!(matches!(
            compute_verified_top30(&w_missing),
            Err(TallyError::InvalidSignature(_))
        ));

        // Forged session_signature (signed by attacker instead of victim, or wrong domain) MUST be rejected!
        let mut forged_ack = make_session_delegation(&owner, &victim, "2026-12-16T00:00:00Z");
        forged_ack.session_signature = forged_ack.signature.clone();
        let mut w_forged = witness_for(
            "2026-12-14",
            "domain",
            "example.com",
            vec![c_victim.clone()],
            vec![],
            vec![],
        );
        w_forged.session_delegations = vec![forged_ack];
        assert!(matches!(
            compute_verified_top30(&w_forged),
            Err(TallyError::InvalidSignature(_))
        ));

        // Wrong domain on session_signature (reusing DELEGATE_V1 instead of DELEGATE_ACK_V1) MUST be rejected!
        let mut wrong_domain_ack = make_session_delegation(&owner, &victim, "2026-12-16T00:00:00Z");
        let wrong_msg = format!(
            "{}\n{}\n{}\n{}",
            SESSION_DELEGATE_SIG_DOMAIN,
            wrong_domain_ack.owner_wallet,
            wrong_domain_ack.session_pubkey,
            wrong_domain_ack.expires_at
        );
        wrong_domain_ack.session_signature =
            bs58::encode(victim.sign(wrong_msg.as_bytes()).to_bytes()).into_string();
        let mut w_wrong_domain = witness_for(
            "2026-12-14",
            "domain",
            "example.com",
            vec![c_victim.clone()],
            vec![],
            vec![],
        );
        w_wrong_domain.session_delegations = vec![wrong_domain_ack];
        assert!(matches!(
            compute_verified_top30(&w_wrong_domain),
            Err(TallyError::InvalidSignature(_))
        ));

        // (ii) Self-delegation (owner == session) MUST be rejected!
        let self_deleg = make_session_delegation(&owner, &owner, "2026-12-16T00:00:00Z");
        let mut w_self = witness_for(
            "2026-12-14",
            "domain",
            "example.com",
            vec![c_victim.clone()],
            vec![],
            vec![],
        );
        w_self.session_delegations = vec![self_deleg];
        assert!(matches!(
            compute_verified_top30(&w_self),
            Err(TallyError::InvalidField(_))
        ));

        // (iii) Transitive delegation chain `A -> B -> C` MUST be rejected in either order!
        let d_ab = make_session_delegation(&owner, &victim, "2026-12-16T00:00:00Z");
        let d_bc = make_session_delegation(&victim, &key_c, "2026-12-16T00:00:00Z");
        let mut w_chain_1 = witness_for(
            "2026-12-14",
            "domain",
            "example.com",
            vec![c_victim.clone()],
            vec![],
            vec![],
        );
        w_chain_1.session_delegations = vec![d_ab.clone(), d_bc.clone()];
        assert!(matches!(
            compute_verified_top30(&w_chain_1),
            Err(TallyError::InvalidField(_))
        ));

        let mut w_chain_2 = witness_for(
            "2026-12-14",
            "domain",
            "example.com",
            vec![c_victim],
            vec![],
            vec![],
        );
        w_chain_2.session_delegations = vec![d_bc, d_ab];
        assert!(matches!(
            compute_verified_top30(&w_chain_2),
            Err(TallyError::InvalidField(_))
        ));
    }

    #[test]
    fn mv3_3_and_lv3_19_domain_subdomains_topnews_board_exclusion_and_legacy_redirects() {
        let a1 = kp(50);

        // Subdomains match `domain:example.com`, suffix lookalikes do NOT
        let c_sub = make_comment_on(
            &a1,
            "cmt_sub",
            "subdomain comment",
            "2026-12-14T10:00:00Z",
            "url",
            "https://blog.example.com/post/1",
        );
        let out_sub = compute_verified_top30(&witness_for(
            "2026-12-14",
            "domain",
            "example.com",
            vec![c_sub],
            vec![],
            vec![],
        ))
        .expect("subdomain must match apex domain pool");
        assert_eq!(out_sub.winners[0].score, 1);

        let c_fake = make_comment_on(
            &a1,
            "cmt_fake",
            "lookalike",
            "2026-12-14T10:00:00Z",
            "url",
            "https://evil-example.com/post/1",
        );
        assert!(matches!(
            compute_verified_top30(&witness_for(
                "2026-12-14",
                "domain",
                "example.com",
                vec![c_fake],
                vec![],
                vec![]
            )),
            Err(TallyError::PoolScopeMismatch(_))
        ));

        // TopNews board URLs MUST be excluded from `domain:topnews.network`
        let c_tn_board = make_comment_on(
            &a1,
            "cmt_tn_board",
            "board comment",
            "2026-12-14T10:00:00Z",
            "url",
            "https://topnews.network/crypto/item/42",
        );
        assert!(matches!(
            compute_verified_top30(&witness_for(
                "2026-12-14",
                "domain",
                "topnews.network",
                vec![c_tn_board],
                vec![],
                vec![]
            )),
            Err(TallyError::PoolScopeMismatch(_))
        ));

        // Non-board TopNews URL is allowed in `domain:topnews.network`
        let c_tn_about = make_comment_on(
            &a1,
            "cmt_tn_about",
            "about page",
            "2026-12-14T10:00:00Z",
            "url",
            "https://topnews.network/about",
        );
        assert_eq!(
            compute_verified_top30(&witness_for(
                "2026-12-14",
                "domain",
                "topnews.network",
                vec![c_tn_about],
                vec![],
                vec![]
            ))
            .unwrap()
            .winners[0]
                .score,
            1
        );

        // L-V3-19 legacy redirect paths `/denizen/lo-fi-music/` and `/degen/psychedelics/`
        let c_lofi = make_comment_on(
            &a1,
            "cmt_lofi",
            "lofi",
            "2026-12-14T10:00:00Z",
            "url",
            "https://topnews.network/denizen/lo-fi-music/item/7",
        );
        assert_eq!(
            compute_verified_top30(&witness_for(
                "2026-12-14",
                "board",
                "topnews:health-and-fitness",
                vec![c_lofi],
                vec![],
                vec![]
            ))
            .unwrap()
            .winners[0]
                .score,
            1
        );

        let c_psych = make_comment_on(
            &a1,
            "cmt_psych",
            "psych",
            "2026-12-14T10:00:00Z",
            "url",
            "https://topnews.network/degen/psychedelics/item/9",
        );
        assert_eq!(
            compute_verified_top30(&witness_for(
                "2026-12-14",
                "board",
                "topnews:psychedelia",
                vec![c_psych],
                vec![],
                vec![]
            ))
            .unwrap()
            .winners[0]
                .score,
            1
        );

        // Non-default port on TopNews board URL MUST fail
        let c_port = make_comment_on(
            &a1,
            "cmt_port",
            "bad port",
            "2026-12-14T10:00:00Z",
            "url",
            "https://topnews.network:8080/crypto/item/1",
        );
        assert!(matches!(
            compute_verified_top30(&witness_for(
                "2026-12-14",
                "board",
                "topnews:crypto",
                vec![c_port],
                vec![],
                vec![]
            )),
            Err(TallyError::PoolScopeMismatch(_))
        ));
    }

    #[test]
    fn c_v4_07_and_c_v4_08_canonical_comment_id_binding_blocks_vote_theft_and_delete_evasion() {
        // C-V4-07: Cross-system SHA-256 topic hash vector matching Solidity PrizePoolVault
        let hash = compute_pool_topic_hash("domain", "example.com");
        let hex_hash: String = hash.iter().map(|b| format!("{:02x}", b)).collect();
        assert_eq!(
            hex_hash,
            "f2c8245fa66ff7643d4271d315ecd7b7eacd32bcbbb5be2dcd1b88f07db4dc26"
        );

        // C-V4-08: Exact cross-language parity with `@commentzrus/protocol-sdk` canonicalJson & computeContentAddressedCommentId
        let parity_comment = SignedCommentV1 {
            comment_id: String::new(),
            cid: "QmParity".to_string(),
            cid_hash: sha256_hex("QmParity"),
            protocol: "comment-protocol".to_string(),
            schema: "comment.v1".to_string(),
            author: "11111111111111111111111111111111".to_string(),
            target: CommentTarget {
                target_type: "url".to_string(),
                id: "https://example.com/article".to_string(),
            },
            target_hash: "aa".repeat(32),
            parent: None,
            body: "hello \"world\"\nline2\\tab\tctrl\x01".to_string(),
            created_at: "2026-12-14T08:00:00.000Z".to_string(),
            nonce: "n-1".to_string(),
            client: "zk-test".to_string(),
            signature: "sig123".to_string(),
        };
        assert_eq!(
            compute_comment_id(&parity_comment),
            "2f3f9fc41643d12fa16f55ea83610eb8b7fa812e1b4399b8cddf17dbd1282443"
        );

        // Vote theft attack: attacker assigns victim's (comment_id, cid, cid_hash) to attacker's own signed comment
        let victim = kp(60);
        let attacker = kp(61);
        let voter = kp(62);
        let c_victim = make_comment(&victim, "victim_popular", "great insight");
        let v_for_victim = make_vote(&voter, &c_victim, 1, "2026-12-14T09:00:00.000Z", "v1");

        let mut c_attacker_steal = make_comment(&attacker, "attacker_spam", "spam");
        c_attacker_steal.comment_id = c_victim.comment_id.clone();
        c_attacker_steal.cid = c_victim.cid.clone();
        c_attacker_steal.cid_hash = c_victim.cid_hash.clone();

        let w_theft = witness_for(
            "2026-12-14",
            "domain",
            "example.com",
            vec![c_attacker_steal],
            vec![v_for_victim],
            vec![],
        );
        assert!(matches!(
            compute_verified_top30(&w_theft),
            Err(TallyError::CommentIdMismatch(_))
        ));

        // Delete/downvote evasion: relabeling a deleted comment's comment_id MUST fail
        let mut c_evade = c_victim.clone();
        c_evade.comment_id = sha256_hex("evaded-id");
        let d_victim = make_delete(&victim, &c_victim);
        let w_evade = witness_for(
            "2026-12-14",
            "domain",
            "example.com",
            vec![c_evade],
            vec![],
            vec![d_victim],
        );
        assert!(matches!(
            compute_verified_top30(&w_evade),
            Err(TallyError::CommentIdMismatch(_))
        ));
    }

    #[test]
    fn h_v4_28_dual_signed_evm_binding_blocks_hijack_replay_and_dedups_top30_in_rank_order() {
        let winner = kp(70);
        let low_rank = kp(71);
        let non_commenter = kp(72);
        let voter1 = kp(73);
        let voter2 = kp(74);

        let shared_eth_priv = evm_priv(77);
        let shared_eth_addr = evm_sig::test_evm_address_from_privkey(&shared_eth_priv);
        let other_eth_priv = evm_priv(88);

        let c_win = make_comment(&winner, "win_1", "top ranked");
        let c_low = make_comment(&low_rank, "low_1", "runner up");
        let v1 = make_vote(&voter1, &c_win, 1, "2026-12-14T09:00:00.000Z", "v1");
        let v2 = make_vote(&voter2, &c_win, 1, "2026-12-14T09:05:00.000Z", "v2");

        // 1. Missing or wrong-ETH-key evm_signature MUST fail (blocks vanity 1... Solana hijack!)
        let mut hijacked = make_evm_binding_at(
            &non_commenter,
            &other_eth_priv,
            "2026-12-14T08:00:00.000Z",
            "hijack-1",
        );
        hijacked.evm_address = shared_eth_addr;
        // Re-sign ONLY the Solana side without owning `shared_eth_priv`
        let hijack_msg = format!(
            "{}\n{}\n{}\n{}\n{}",
            EVM_LINK_SIG_DOMAIN,
            hijacked.solana_wallet,
            format_evm_hex(&shared_eth_addr),
            hijacked.created_at,
            hijacked.nonce
        );
        hijacked.signature =
            bs58::encode(non_commenter.sign(hijack_msg.as_bytes()).to_bytes()).into_string();
        let mut w_hijack = witness_for(
            "2026-12-14",
            "domain",
            "example.com",
            vec![c_win.clone()],
            vec![v1.clone(), v2.clone()],
            vec![],
        );
        w_hijack.evm_bindings = vec![hijacked];
        assert!(matches!(
            compute_verified_top30(&w_hijack),
            Err(TallyError::InvalidSignature(_))
        ));

        // 2. Historical unbind replayed at end of witness.evm_bindings CANNOT wipe a newer binding!
        let old_unbind = make_evm_unbind_at(&winner, "2026-12-14T08:00:00.000Z", "unbind-old");
        let new_bind = make_evm_binding_at(
            &winner,
            &shared_eth_priv,
            "2026-12-14T10:00:00.000Z",
            "bind-new",
        );

        // 3. Even if `non_commenter` and `low_rank` BOTH legitimately control `shared_eth_priv`,
        //    cross-wallet uniqueness is enforced strictly on final Top-30 in rank order:
        //    Rank #1 (`winner`, score 3) keeps `shared_eth_addr`, while Rank #2 (`low_rank`, score 1) gets 0!
        let b_non_commenter = make_evm_binding_at(
            &non_commenter,
            &shared_eth_priv,
            "2026-12-14T08:01:00.000Z",
            "nc-1",
        );
        let b_low_rank = make_evm_binding_at(
            &low_rank,
            &shared_eth_priv,
            "2026-12-14T08:02:00.000Z",
            "lr-1",
        );

        let mut w_rank_dedup = witness_for(
            "2026-12-14",
            "domain",
            "example.com",
            vec![c_win, c_low],
            vec![v1, v2],
            vec![],
        );
        // Put old_unbind AFTER new_bind to prove witness-order independence
        w_rank_dedup.evm_bindings = vec![b_non_commenter, b_low_rank, new_bind, old_unbind];

        let out = compute_verified_top30(&w_rank_dedup).expect("rank-order dedup succeeds");
        assert_eq!(out.winners.len(), 2);
        assert_eq!(out.winners[0].wallet, pk_b58(&winner));
        assert_eq!(out.winners[0].score, 3);
        assert_eq!(out.winners[0].evm_address, shared_eth_addr);
        assert_eq!(out.winners[1].wallet, pk_b58(&low_rank));
        assert_eq!(out.winners[1].score, 1);
        assert_eq!(out.winners[1].evm_address, [0u8; 20]);
    }

    #[test]
    fn m_v4_30_expired_delegated_session_key_cannot_double_vote_self_vote_comment_or_delete() {
        let author_owner = kp(80);
        let author_sess = kp(81);
        let voter_owner = kp(82);
        let voter_sess = kp(83);

        let expiry = "2026-12-14T10:00:00.000Z";
        let c_valid = make_comment_at(&author_sess, "valid_c", "posted before expiry", "2026-12-14T09:00:00.000Z");
        // Comment posted by `author_sess` AFTER expiry MUST be skipped (not credited to owner OR session_pubkey!)
        let c_expired = make_comment_at(&author_sess, "expired_c", "posted after expiry", "2026-12-14T11:00:00.000Z");

        // 1. `voter_sess` votes BEFORE expiry (credited to voter_owner -> +1) AND votes AGAIN AFTER expiry
        //    (MUST NOT fall back to voter_sess as a second distinct voter!).
        let v_before = make_vote(&voter_sess, &c_valid, 1, "2026-12-14T09:30:00.000Z", "vb1");
        let v_after = make_vote(&voter_sess, &c_valid, 1, "2026-12-14T11:30:00.000Z", "va1");

        // 2. `author_sess` tries to self-vote on `c_valid` AFTER expiry (MUST NOT fall back to independent voter!).
        let self_v_after = make_vote(&author_sess, &c_valid, 1, "2026-12-14T11:45:00.000Z", "sva1");

        // 3. `author_sess` tries to delete `c_valid` AFTER expiry (MUST be skipped!).
        let d_after = make_delete_at(&author_sess, &c_valid, "2026-12-14T12:00:00.000Z");

        let mut witness = witness_for(
            "2026-12-14",
            "domain",
            "example.com",
            vec![c_valid, c_expired],
            vec![v_before, v_after, self_v_after],
            vec![d_after],
        );
        witness.session_delegations = vec![
            make_session_delegation(&author_owner, &author_sess, expiry),
            make_session_delegation(&voter_owner, &voter_sess, expiry),
        ];

        let out = compute_verified_top30(&witness).expect("tally succeeds skipping expired actions");
        assert_eq!(out.winners.len(), 1);
        assert_eq!(out.winners[0].wallet, pk_b58(&author_owner));
        // Only c_valid counted (1 comment), only v_before counted (+1): score == 2 (not 3, not 4, not deleted!)
        assert_eq!(out.winners[0].comment_count, 1);
        assert_eq!(out.winners[0].score, 2);
    }
}
