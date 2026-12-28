use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use bincode::Options;
use comment_protocol_zk_tally::{
    compute_verified_top30,
    journal::{decode_journal, encode_journal},
    TallyWitness,
};
use methods::{COMMENT_PROTOCOL_RISC0_GUEST_ELF, COMMENT_PROTOCOL_RISC0_GUEST_ID};
use risc0_zkvm::{default_prover, sha::Digestible, ExecutorEnv, ProverOpts, Receipt};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::io::{self, Read, Write};

const MAX_SEAL_BYTES: usize = 16 * 1024 * 1024;
const MAX_STDIN_BYTES: u64 = 24 * 1024 * 1024;

#[derive(Debug, Deserialize)]
struct ProveInput {
    witness: TallyWitness,
    #[serde(default, rename = "imageId")]
    image_id: String,
    #[serde(default, rename = "proofMode")]
    proof_mode: String,
}

#[derive(Serialize)]
struct ProveOutput {
    seal: String,
    #[serde(rename = "claimDigest")]
    claim_digest: String,
    #[serde(rename = "journalHex")]
    journal_hex: String,
    #[serde(rename = "journalHash")]
    journal_hash: String,
    #[serde(rename = "imageId")]
    image_id: String,
    #[serde(rename = "dailyVoteRoot")]
    daily_vote_root: String,
    #[serde(rename = "epochDate")]
    epoch_date: String,
    #[serde(rename = "winnerCount")]
    winner_count: usize,
    #[serde(rename = "proofMode")]
    proof_mode: String,
}

#[derive(Debug, Deserialize)]
struct VerifyInput {
    seal: String,
    #[serde(default, rename = "journalHex")]
    journal_hex: Option<String>,
    #[serde(default, rename = "imageId")]
    image_id: Option<String>,
}

#[derive(Serialize)]
struct VerifyOutput {
    verified: bool,
    reason: String,
    #[serde(rename = "imageId", skip_serializing_if = "Option::is_none")]
    image_id: Option<String>,
    #[serde(rename = "journalHash", skip_serializing_if = "Option::is_none")]
    journal_hash: Option<String>,
    #[serde(rename = "dailyVoteRoot", skip_serializing_if = "Option::is_none")]
    daily_vote_root: Option<String>,
    #[serde(rename = "epochDate", skip_serializing_if = "Option::is_none")]
    epoch_date: Option<String>,
    #[serde(rename = "winnerCount", skip_serializing_if = "Option::is_none")]
    winner_count: Option<usize>,
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

fn is_dev_mode_env_set() -> bool {
    match std::env::var("RISC0_DEV_MODE") {
        Ok(val) => {
            let v = val.trim().to_ascii_lowercase();
            !v.is_empty() && v != "0" && v != "false"
        }
        Err(_) => false,
    }
}

fn image_id_hex(id: [u32; 8]) -> String {
    hex::encode(
        id.iter()
            .flat_map(|word| word.to_le_bytes())
            .collect::<Vec<u8>>(),
    )
}

fn bincode_options() -> impl Options {
    bincode::DefaultOptions::new()
        .with_fixint_encoding()
        .allow_trailing_bytes()
        .with_limit(MAX_SEAL_BYTES as u64)
}

fn resolve_prover_opts(requested_mode: &str) -> Result<(ProverOpts, String), String> {
    let server_policy = std::env::var("RISC0_PROOF_MODE")
        .unwrap_or_else(|_| "stark".to_string())
        .trim()
        .to_ascii_lowercase();
    let canonical_policy = match server_policy.as_str() {
        "groth16" | "succinct" | "stark" => server_policy,
        other => {
            return Err(format!(
                "unsupported server RISC0_PROOF_MODE policy: {other}"
            ))
        }
    };
    let req = requested_mode.trim().to_ascii_lowercase();
    if !req.is_empty() && req != canonical_policy {
        return Err(format!(
            "requested proofMode '{req}' does not match server policy '{canonical_policy}'"
        ));
    }
    match canonical_policy.as_str() {
        "groth16" => Ok((ProverOpts::groth16(), "groth16".to_string())),
        "succinct" => Ok((ProverOpts::succinct(), "succinct".to_string())),
        "stark" => Ok((ProverOpts::composite(), "stark".to_string())),
        _ => unreachable!(),
    }
}

fn prove_from_input(input: ProveInput) -> Result<ProveOutput, String> {
    if is_dev_mode_env_set() {
        return Err("RISC0_DEV_MODE is forbidden in comment-protocol-host-prover".to_string());
    }
    let expected_image_id = image_id_hex(COMMENT_PROTOCOL_RISC0_GUEST_ID);
    let requested_image_id = input.image_id.trim();
    if !requested_image_id.is_empty() && requested_image_id != expected_image_id {
        return Err("requested imageId does not match compiled guest imageId".to_string());
    }

    // Pre-flight deterministic tally validation before spinning up the zkVM prover
    let expected_public = compute_verified_top30(&input.witness)
        .map_err(|e| format!("witness preflight failed: {e:?}"))?;
    let expected_journal =
        encode_journal(&expected_public).map_err(|e| format!("journal encode failed: {e:?}"))?;

    let env = ExecutorEnv::builder()
        .write(&input.witness)
        .map_err(|e| format!("executor write: {e}"))?
        .build()
        .map_err(|e| format!("executor build: {e}"))?;

    let (opts, proof_mode) = resolve_prover_opts(&input.proof_mode)?;
    let prover = default_prover();
    let receipt = prover
        .prove_with_opts(env, COMMENT_PROTOCOL_RISC0_GUEST_ELF, &opts)
        .map_err(|e| format!("prove failed: {e}"))?
        .receipt;

    receipt
        .verify(COMMENT_PROTOCOL_RISC0_GUEST_ID)
        .map_err(|e| format!("self-verify failed: {e}"))?;

    if receipt.journal.bytes != expected_journal {
        return Err("guest committed journal mismatch".to_string());
    }

    let journal_hex = hex::encode(&receipt.journal.bytes);
    let journal_hash = sha256_hex(&receipt.journal.bytes);
    // M-V4-30: Fail hard if receipt.claim() fails instead of silently substituting journal_hash!
    let claim = receipt
        .claim()
        .map_err(|e| format!("failed to extract receipt claim digest: {e}"))?;
    let claim_bytes: [u8; 32] = claim
        .digest()
        .as_bytes()
        .try_into()
        .map_err(|_| "unexpected receipt claim digest length".to_string())?;
    let claim_digest = hex::encode(claim_bytes);

    let seal_bytes = bincode_options()
        .serialize(&receipt)
        .map_err(|e| format!("receipt serialize: {e}"))?;

    Ok(ProveOutput {
        seal: B64.encode(seal_bytes),
        claim_digest,
        journal_hex,
        journal_hash,
        image_id: expected_image_id,
        daily_vote_root: hex::encode(expected_public.daily_vote_root),
        epoch_date: expected_public.epoch_date,
        winner_count: expected_public.winners.len(),
        proof_mode,
    })
}

fn verify_from_input(input: VerifyInput) -> VerifyOutput {
    if is_dev_mode_env_set() {
        return VerifyOutput {
            verified: false,
            reason: "dev_mode_forbidden".to_string(),
            image_id: None,
            journal_hash: None,
            daily_vote_root: None,
            epoch_date: None,
            winner_count: None,
        };
    }

    let expected_image_id = image_id_hex(COMMENT_PROTOCOL_RISC0_GUEST_ID);
    if let Some(ref req_id) = input.image_id {
        let trimmed = req_id.trim();
        if !trimmed.is_empty() && trimmed != expected_image_id {
            return VerifyOutput {
                verified: false,
                reason: "image_id_mismatch".to_string(),
                image_id: Some(expected_image_id),
                journal_hash: None,
                daily_vote_root: None,
                epoch_date: None,
                winner_count: None,
            };
        }
    }

    let raw_seal = match B64.decode(input.seal.trim()) {
        Ok(b) if b.len() <= MAX_SEAL_BYTES => b,
        _ => {
            return VerifyOutput {
                verified: false,
                reason: "invalid_seal_encoding".to_string(),
                image_id: Some(expected_image_id),
                journal_hash: None,
                daily_vote_root: None,
                epoch_date: None,
                winner_count: None,
            };
        }
    };

    let receipt: Receipt = match bincode_options().deserialize(&raw_seal) {
        Ok(r) => r,
        Err(_) => {
            return VerifyOutput {
                verified: false,
                reason: "invalid_receipt_format".to_string(),
                image_id: Some(expected_image_id),
                journal_hash: None,
                daily_vote_root: None,
                epoch_date: None,
                winner_count: None,
            };
        }
    };

    if receipt.verify(COMMENT_PROTOCOL_RISC0_GUEST_ID).is_err() {
        return VerifyOutput {
            verified: false,
            reason: "risc0_receipt_verify_failed".to_string(),
            image_id: Some(expected_image_id),
            journal_hash: None,
            daily_vote_root: None,
            epoch_date: None,
            winner_count: None,
        };
    }

    let actual_journal_hex = hex::encode(&receipt.journal.bytes);
    if let Some(ref expected_hex) = input.journal_hex {
        let clean = expected_hex.trim().trim_start_matches("0x").to_ascii_lowercase();
        if !clean.is_empty() && clean != actual_journal_hex {
            return VerifyOutput {
                verified: false,
                reason: "journal_hex_mismatch".to_string(),
                image_id: Some(expected_image_id),
                journal_hash: Some(sha256_hex(&receipt.journal.bytes)),
                daily_vote_root: None,
                epoch_date: None,
                winner_count: None,
            };
        }
    }

    let decoded = match decode_journal(&receipt.journal.bytes) {
        Ok(d) => d,
        Err(_) => {
            return VerifyOutput {
                verified: false,
                reason: "invalid_tally_journal_layout".to_string(),
                image_id: Some(expected_image_id),
                journal_hash: Some(sha256_hex(&receipt.journal.bytes)),
                daily_vote_root: None,
                epoch_date: None,
                winner_count: None,
            };
        }
    };

    VerifyOutput {
        verified: true,
        reason: "risc0_crypto_verified".to_string(),
        image_id: Some(expected_image_id),
        journal_hash: Some(sha256_hex(&receipt.journal.bytes)),
        daily_vote_root: Some(hex::encode(decoded.daily_vote_root)),
        epoch_date: Some(format!(
            "{:04}-{:02}-{:02}",
            decoded.epoch_yyyymmdd / 10000,
            (decoded.epoch_yyyymmdd / 100) % 100,
            decoded.epoch_yyyymmdd % 100
        )),
        winner_count: Some(decoded.winners.len()),
    }
}

fn read_stdin_bounded() -> Result<String, String> {
    let mut raw = String::new();
    io::stdin()
        .take(MAX_STDIN_BYTES + 1)
        .read_to_string(&mut raw)
        .map_err(|e| format!("stdin read failed: {e}"))?;
    if raw.len() as u64 > MAX_STDIN_BYTES {
        return Err("stdin payload exceeds 24 MiB limit".to_string());
    }
    Ok(raw)
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.iter().any(|a| a == "--print-image-id") {
        println!("{}", image_id_hex(COMMENT_PROTOCOL_RISC0_GUEST_ID));
        return;
    }

    let raw = match read_stdin_bounded() {
        Ok(s) => s,
        Err(e) => {
            eprintln!("{e}");
            std::process::exit(1);
        }
    };

    if args.iter().any(|a| a == "--verify") {
        let parsed: VerifyInput = match serde_json::from_str(&raw) {
            Ok(v) => v,
            Err(e) => {
                let out = VerifyOutput {
                    verified: false,
                    reason: format!("invalid_verify_json: {e}"),
                    image_id: None,
                    journal_hash: None,
                    daily_vote_root: None,
                    epoch_date: None,
                    winner_count: None,
                };
                println!("{}", serde_json::to_string(&out).unwrap_or_default());
                return;
            }
        };
        let out = verify_from_input(parsed);
        let json = serde_json::to_string(&out).unwrap_or_default();
        let _ = io::stdout().write_all(json.as_bytes());
        let _ = io::stdout().write_all(b"\n");
        return;
    }

    let parsed: ProveInput = match serde_json::from_str(&raw) {
        Ok(v) => v,
        Err(e) => {
            eprintln!("invalid prove input json: {e}");
            std::process::exit(1);
        }
    };

    match prove_from_input(parsed) {
        Ok(out) => {
            let json = serde_json::to_string(&out).unwrap_or_default();
            let _ = io::stdout().write_all(json.as_bytes());
            let _ = io::stdout().write_all(b"\n");
        }
        Err(e) => {
            eprintln!("{e}");
            std::process::exit(1);
        }
    }
}
