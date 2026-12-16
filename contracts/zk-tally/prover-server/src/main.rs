use axum::{
    extract::{DefaultBodyLimit, State},
    http::{HeaderMap, StatusCode},
    routing::{get, post},
    Json, Router,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    env,
    fs,
    net::SocketAddr,
    process::Stdio,
    sync::Arc,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tokio::{io::AsyncWriteExt, process::Command, sync::Semaphore};

const MAX_HTTP_BODY_BYTES: usize = 20 * 1024 * 1024; // 20 MiB for large daily witness batches
const DEFAULT_IMAGE_ID_FILE: &str = "/etc/comment-protocol/guest-image-id";

#[derive(Clone)]
struct AppState {
    image_id: String,
    proving_mode: String,
    proof_mode: String,
    prover_cmd: Option<String>,
    service_tokens: Vec<String>,
    cmd_timeout: Duration,
    concurrency: Arc<Semaphore>,
}

#[derive(Serialize)]
struct HealthResponse {
    service: &'static str,
    status: &'static str,
    mode: String,
    #[serde(rename = "proofMode")]
    proof_mode: String,
    #[serde(rename = "imageId")]
    image_id: String,
    timestamp: String,
}

#[derive(Debug, Deserialize)]
struct ProveRequest {
    witness: serde_json::Value,
    #[serde(default, rename = "proofMode")]
    proof_mode: Option<String>,
}

#[derive(Serialize)]
struct ExternalProveInput {
    witness: serde_json::Value,
    #[serde(rename = "imageId")]
    image_id: String,
    #[serde(rename = "proofMode")]
    proof_mode: String,
}

#[derive(Deserialize)]
struct ExternalProveOutput {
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

#[derive(Serialize)]
struct ReceiptPayload {
    system: &'static str,
    #[serde(rename = "proofMode")]
    proof_mode: String,
    #[serde(rename = "imageId")]
    image_id: String,
    #[serde(rename = "journalHex")]
    journal_hex: String,
    #[serde(rename = "journalHash")]
    journal_hash: String,
    #[serde(rename = "claimDigest")]
    claim_digest: String,
    seal: String,
    #[serde(rename = "dailyVoteRoot")]
    daily_vote_root: String,
    #[serde(rename = "epochDate")]
    epoch_date: String,
    #[serde(rename = "winnerCount")]
    winner_count: usize,
}

#[derive(Serialize)]
struct ProveResponse {
    ok: bool,
    backend: &'static str,
    #[serde(rename = "proofHash")]
    proof_hash: String,
    #[serde(rename = "provingMs")]
    proving_ms: u128,
    receipt: ReceiptPayload,
}

#[derive(Debug, Deserialize, Serialize)]
struct VerifyRequest {
    seal: String,
    #[serde(default, rename = "journalHex")]
    journal_hex: Option<String>,
    #[serde(default, rename = "imageId")]
    image_id: Option<String>,
}

#[derive(Debug, Deserialize, Serialize)]
struct VerifyResponse {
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

#[derive(Serialize)]
struct ErrorResponse {
    error: String,
}

fn now_iso_utc() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    format!("{secs}")
}

fn is_production_env() -> bool {
    let node_env = env::var("NODE_ENV").unwrap_or_default().to_ascii_lowercase();
    let app_env = env::var("APP_ENV").unwrap_or_default().to_ascii_lowercase();
    node_env == "production" || app_env == "production"
}

fn is_dev_mode_env_set() -> bool {
    match env::var("RISC0_DEV_MODE") {
        Ok(val) => {
            let v = val.trim().to_ascii_lowercase();
            !v.is_empty() && v != "0" && v != "false"
        }
        Err(_) => false,
    }
}

fn resolve_service_tokens_from_raw(raw: &str) -> Vec<String> {
    raw.split(',')
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect()
}

fn resolve_service_tokens() -> Vec<String> {
    let raw = env::var("RISC0_PROVER_TOKENS")
        .or_else(|_| env::var("RISC0_PROVER_TOKEN"))
        .or_else(|_| env::var("RISC0_PROVER_API_KEY"))
        .or_else(|_| env::var("CRON_SECRET"))
        .unwrap_or_default();
    resolve_service_tokens_from_raw(&raw)
}

fn resolve_image_id() -> String {
    if let Ok(v) = env::var("RISC0_IMAGE_ID") {
        let trimmed = v.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    if let Ok(from_file) = fs::read_to_string(DEFAULT_IMAGE_ID_FILE) {
        let trimmed = from_file.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    "comment-protocol-dev-image".to_string()
}

fn validate_production_config(
    is_prod: bool,
    proving_mode: &str,
    image_id: &str,
    prover_cmd: &Option<String>,
    service_tokens: &[String],
    dev_mode_set: bool,
) -> Result<(), String> {
    if !is_prod {
        return Ok(());
    }
    if dev_mode_set {
        return Err("RISC0_DEV_MODE cannot be enabled in production".to_string());
    }
    if proving_mode != "exec" {
        return Err("RISC0_PROVING_MODE must be 'exec' in production".to_string());
    }
    if prover_cmd.as_deref().map(str::trim).unwrap_or("").is_empty() {
        return Err("RISC0_PROVER_CMD is required in production".to_string());
    }
    if image_id.is_empty() || image_id == "comment-protocol-dev-image" {
        return Err("RISC0_IMAGE_ID must be a real compiled guest digest in production".to_string());
    }
    if service_tokens.is_empty() || service_tokens.iter().any(|t| t.len() < 16) {
        return Err(
            "RISC0_PROVER_TOKEN (or RISC0_PROVER_API_KEY, >= 16 chars) is required in production"
                .to_string(),
        );
    }
    Ok(())
}

fn constant_time_eq_str(a: &str, b: &str) -> bool {
    if a.is_empty() || b.is_empty() {
        return false;
    }
    let da = Sha256::digest(a.as_bytes());
    let db = Sha256::digest(b.as_bytes());
    let mut diff: u8 = 0;
    for (x, y) in da.iter().zip(db.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn verify_service_auth(
    headers: &HeaderMap,
    state: &AppState,
) -> Result<(), (StatusCode, Json<ErrorResponse>)> {
    let header_tok = headers
        .get("x-comment-protocol-prover-token")
        .or_else(|| headers.get("x-prover-key"))
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .unwrap_or("");
    let bearer_tok = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.strip_prefix("Bearer "))
        .map(str::trim)
        .unwrap_or("");

    let candidate = if !header_tok.is_empty() {
        header_tok
    } else {
        bearer_tok
    };

    if !candidate.is_empty()
        && state
            .service_tokens
            .iter()
            .any(|expected| constant_time_eq_str(candidate, expected))
    {
        return Ok(());
    }

    Err((
        StatusCode::UNAUTHORIZED,
        Json(ErrorResponse {
            error: "prover_auth_required".to_string(),
        }),
    ))
}

async fn run_host_prover_cmd(
    state: &AppState,
    extra_args: &[&str],
    stdin_payload: &[u8],
) -> Result<String, (StatusCode, Json<ErrorResponse>)> {
    let cmd_path = state.prover_cmd.as_deref().unwrap_or("").trim();
    if cmd_path.is_empty() {
        return Err((
            StatusCode::SERVICE_UNAVAILABLE,
            Json(ErrorResponse {
                error: "RISC0_PROVER_CMD is not configured".to_string(),
            }),
        ));
    }

    let _permit = state.concurrency.acquire().await.map_err(|_| {
        (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(ErrorResponse {
                error: "prover concurrency semaphore closed".to_string(),
            }),
        )
    })?;

    let mut child = Command::new(cmd_path)
        .args(extra_args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(ErrorResponse {
                    error: format!("failed to spawn host prover: {e}"),
                }),
            )
        })?;

    if let Some(mut stdin) = child.stdin.take() {
        stdin.write_all(stdin_payload).await.map_err(|e| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(ErrorResponse {
                    error: format!("failed to write witness to host prover: {e}"),
                }),
            )
        })?;
        drop(stdin);
    }

    let output = tokio::time::timeout(state.cmd_timeout, child.wait_with_output())
        .await
        .map_err(|_| {
            (
                StatusCode::GATEWAY_TIMEOUT,
                Json(ErrorResponse {
                    error: format!(
                        "host prover timed out after {}s",
                        state.cmd_timeout.as_secs()
                    ),
                }),
            )
        })?
        .map_err(|e| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(ErrorResponse {
                    error: format!("host prover wait failed: {e}"),
                }),
            )
        })?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err((
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(ErrorResponse {
                error: if stderr.is_empty() {
                    format!("host prover exited with status {}", output.status)
                } else {
                    stderr
                },
            }),
        ));
    }

    String::from_utf8(output.stdout).map_err(|e| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(ErrorResponse {
                error: format!("invalid utf8 from host prover: {e}"),
            }),
        )
    })
}

async fn health_handler(State(state): State<AppState>) -> Json<HealthResponse> {
    Json(HealthResponse {
        service: "comment-protocol-risc0-prover",
        status: "ok",
        mode: state.proving_mode,
        proof_mode: state.proof_mode,
        image_id: state.image_id,
        timestamp: now_iso_utc(),
    })
}

async fn prove_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<ProveRequest>,
) -> Result<Json<ProveResponse>, (StatusCode, Json<ErrorResponse>)> {
    verify_service_auth(&headers, &state)?;

    if state.proving_mode != "exec" {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(ErrorResponse {
                error: format!("unsupported RISC0_PROVING_MODE: {}", state.proving_mode),
            }),
        ));
    }

    let started = Instant::now();
    let proof_mode = req
        .proof_mode
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&state.proof_mode)
        .to_ascii_lowercase();

    let payload = ExternalProveInput {
        witness: req.witness,
        image_id: state.image_id.clone(),
        proof_mode,
    };
    let stdin_bytes = serde_json::to_vec(&payload).map_err(|e| {
        (
            StatusCode::BAD_REQUEST,
            Json(ErrorResponse {
                error: format!("witness serialize failed: {e}"),
            }),
        )
    })?;

    let stdout = run_host_prover_cmd(&state, &[], &stdin_bytes).await?;
    let parsed: ExternalProveOutput = serde_json::from_str(stdout.trim()).map_err(|e| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(ErrorResponse {
                error: format!("invalid host prover json output: {e}"),
            }),
        )
    })?;

    Ok(Json(ProveResponse {
        ok: true,
        backend: "risc0",
        proof_hash: parsed.journal_hash.clone(),
        proving_ms: started.elapsed().as_millis(),
        receipt: ReceiptPayload {
            system: "risc0",
            proof_mode: parsed.proof_mode,
            image_id: parsed.image_id,
            journal_hex: parsed.journal_hex,
            journal_hash: parsed.journal_hash,
            claim_digest: parsed.claim_digest,
            seal: parsed.seal,
            daily_vote_root: parsed.daily_vote_root,
            epoch_date: parsed.epoch_date,
            winner_count: parsed.winner_count,
        },
    }))
}

async fn verify_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<VerifyRequest>,
) -> Result<Json<VerifyResponse>, (StatusCode, Json<ErrorResponse>)> {
    verify_service_auth(&headers, &state)?;

    if req.seal.trim().is_empty() {
        return Ok(Json(VerifyResponse {
            verified: false,
            reason: "missing_seal".to_string(),
            image_id: Some(state.image_id),
            journal_hash: None,
            daily_vote_root: None,
            epoch_date: None,
            winner_count: None,
        }));
    }

    let stdin_bytes = serde_json::to_vec(&req).map_err(|e| {
        (
            StatusCode::BAD_REQUEST,
            Json(ErrorResponse {
                error: format!("verify input serialize failed: {e}"),
            }),
        )
    })?;

    let stdout = run_host_prover_cmd(&state, &["--verify"], &stdin_bytes).await?;
    let parsed: VerifyResponse = serde_json::from_str(stdout.trim()).map_err(|e| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(ErrorResponse {
                error: format!("invalid verify json output: {e}"),
            }),
        )
    })?;

    Ok(Json(parsed))
}

fn build_router(state: AppState) -> Router {
    Router::new()
        .route("/health", get(health_handler))
        .route("/prove", post(prove_handler))
        .route("/verify", post(verify_handler))
        .route("/verify-crypto", post(verify_handler))
        .layer(DefaultBodyLimit::max(MAX_HTTP_BODY_BYTES))
        .with_state(state)
}

#[tokio::main]
async fn main() {
    let port = env::var("PORT")
        .ok()
        .and_then(|v| v.parse::<u16>().ok())
        .unwrap_or(4020);
    let is_prod = is_production_env();
    let image_id = resolve_image_id();
    let proving_mode = env::var("RISC0_PROVING_MODE").unwrap_or_else(|_| "exec".to_string());
    let proof_mode = env::var("RISC0_PROOF_MODE").unwrap_or_else(|_| "stark".to_string());
    let prover_cmd = env::var("RISC0_PROVER_CMD")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let service_tokens = resolve_service_tokens();
    let timeout_secs = env::var("RISC0_PROVER_TIMEOUT_SECS")
        .ok()
        .and_then(|v| v.parse::<u64>().ok())
        .filter(|&v| v >= 10)
        .unwrap_or(300);
    let max_concurrency = env::var("RISC0_PROVER_CONCURRENCY")
        .ok()
        .and_then(|v| v.parse::<usize>().ok())
        .filter(|&v| v >= 1)
        .unwrap_or(1);

    if let Err(err) = validate_production_config(
        is_prod,
        &proving_mode,
        &image_id,
        &prover_cmd,
        &service_tokens,
        is_dev_mode_env_set(),
    ) {
        eprintln!("[comment-protocol-risc0-prover] fatal config error: {err}");
        std::process::exit(1);
    }

    let state = AppState {
        image_id: image_id.clone(),
        proving_mode: proving_mode.clone(),
        proof_mode: proof_mode.clone(),
        prover_cmd,
        service_tokens,
        cmd_timeout: Duration::from_secs(timeout_secs),
        concurrency: Arc::new(Semaphore::new(max_concurrency)),
    };

    let app = build_router(state);
    let addr = SocketAddr::from(([0, 0, 0, 0], port));
    println!(
        "[comment-protocol-risc0-prover] listening on http://{addr} (mode={proving_mode}, proof_mode={proof_mode}, image_id={image_id}, concurrency={max_concurrency}, timeout={}s)",
        timeout_secs
    );

    let listener = tokio::net::TcpListener::bind(addr)
        .await
        .expect("failed to bind prover TCP listener");
    axum::serve(listener, app)
        .await
        .expect("prover HTTP server failed");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn production_config_blocks_dev_mode_and_missing_token() {
        let valid_cmd = Some("/usr/local/bin/comment-protocol-host-prover".to_string());
        let valid_id = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        let valid_toks = vec!["super-secret-prover-token-12345".to_string()];

        assert!(validate_production_config(true, "exec", valid_id, &valid_cmd, &valid_toks, false).is_ok());
        assert!(validate_production_config(true, "exec", valid_id, &valid_cmd, &valid_toks, true).is_err());
        assert!(validate_production_config(true, "dev", valid_id, &valid_cmd, &valid_toks, false).is_err());
        assert!(validate_production_config(true, "exec", "comment-protocol-dev-image", &valid_cmd, &valid_toks, false).is_err());
        assert!(validate_production_config(true, "exec", valid_id, &None, &valid_toks, false).is_err());
        assert!(validate_production_config(true, "exec", valid_id, &valid_cmd, &[], false).is_err());
        assert!(validate_production_config(true, "exec", valid_id, &valid_cmd, &["short".to_string()], false).is_err());
    }

    #[test]
    fn service_auth_accepts_bearer_and_custom_header_constant_time() {
        let state = AppState {
            image_id: "abc".to_string(),
            proving_mode: "exec".to_string(),
            proof_mode: "stark".to_string(),
            prover_cmd: None,
            service_tokens: vec!["my-prod-prover-secret-9999".to_string()],
            cmd_timeout: Duration::from_secs(60),
            concurrency: Arc::new(Semaphore::new(1)),
        };

        let empty = HeaderMap::new();
        assert!(verify_service_auth(&empty, &state).is_err());

        let mut bad = HeaderMap::new();
        bad.insert("authorization", "Bearer wrong-token".parse().unwrap());
        assert!(verify_service_auth(&bad, &state).is_err());

        let mut bearer = HeaderMap::new();
        bearer.insert("authorization", "Bearer my-prod-prover-secret-9999".parse().unwrap());
        assert!(verify_service_auth(&bearer, &state).is_ok());

        let mut custom = HeaderMap::new();
        custom.insert("x-comment-protocol-prover-token", "my-prod-prover-secret-9999".parse().unwrap());
        assert!(verify_service_auth(&custom, &state).is_ok());
    }
}
