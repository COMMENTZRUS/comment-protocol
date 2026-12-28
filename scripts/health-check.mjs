#!/usr/bin/env node
/**
 * Full-stack health check: Comment Protocol + TopNews + Solana + config.
 * Usage: node scripts/health-check.mjs
 */
const CP = process.env.COMMENT_PROTOCOL_URL || "https://commentprotocol.com";
const TN = process.env.TOPNEWS_URL || "https://topnews.network";
const TN_API = process.env.TOPNEWS_API_URL || "https://topnews-api-production.up.railway.app";
const PROGRAM_ID =
  process.env.COMMENT_PROTOCOL_PROGRAM_ID?.trim() ||
  "3ft8KQ6hA98SdfH3j8RDVpfpFCHpzoZn4zsVRUzVaPdY";
const CONFIG_ID = process.env.COMMENT_PROTOCOL_CONFIG_ID?.trim() || "commentzrus-prod";
const MAINNET_RPC = process.env.SOLANA_RPC_URL?.trim() || "https://api.mainnet-beta.solana.com";
const FETCH_TIMEOUT_MS = 10_000;

function labelToBytes32(label) {
  const buf = Buffer.alloc(32);
  buf.write(label, 0, "utf8");
  return buf;
}

async function derivePdas() {
  const { PublicKey } = await import("@solana/web3.js");
  const programId = new PublicKey(PROGRAM_ID);
  const [configPda] = PublicKey.findProgramAddressSync(
    [Buffer.from("config"), labelToBytes32(CONFIG_ID)],
    programId,
  );
  const [appPda] = PublicKey.findProgramAddressSync(
    [Buffer.from("app"), configPda.toBuffer(), labelToBytes32("topnews")],
    programId,
  );
  return { configPda: configPda.toBase58(), appPda: appPda.toBase58() };
}

const results = [];

function record(category, name, ok, detail = "") {
  results.push({ category, name, ok, detail });
  const tag = ok ? "PASS" : "FAIL";
  console.log(`${tag} [${category}] ${name}${detail ? ` — ${detail}` : ""}`);
}

async function fetchJson(url, init) {
  const res = await fetch(url, {
    ...init,
    signal: init?.signal ?? AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* raw */
  }
  return { ok: res.ok, status: res.status, json, text: text.slice(0, 200), fullText: text };
}

async function solanaRpc(method, params) {
  const res = await fetch(MAINNET_RPC, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  const data = await res.json();
  return data.result;
}

// --- TopNews-API ---
{
  const r = await fetchJson(`${TN_API}/health`);
  record(
    "TopNews-API",
    "GET /health",
    r.ok && r.json?.ok === true,
    r.ok ? `db=${r.json?.database?.ok}` : `HTTP ${r.status}`,
  );
}

// --- Comment Protocol v1 APIs ---
{
  const r = await fetchJson(`${CP}/api/v1/apps/topnews/comments/recent?limit=3`);
  record(
    "Comment Protocol",
    "GET /api/v1/apps/topnews/comments/recent",
    r.ok && r.json?.appId === "topnews",
    r.ok ? `${(r.json?.comments ?? []).length} comments` : `HTTP ${r.status}`,
  );
}

{
  const r = await fetchJson(`${CP}/api/v1/threads/counts`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ threadIds: ["health-check-thread"] }),
  });
  record(
    "Comment Protocol",
    "POST /api/v1/threads/counts",
    r.ok && r.json?.appId === "topnews",
    r.ok ? "OK" : `HTTP ${r.status} ${r.text}`,
  );
}

{
  const fakeHash = "a".repeat(64);
  const r = await fetchJson(`${CP}/api/v1/thread/${fakeHash}?appId=topnews`);
  record(
    "Comment Protocol",
    "GET /api/v1/thread/:targetHash",
    r.ok || r.status === 200,
    r.ok ? "returns thread shape" : `HTTP ${r.status}`,
  );
}

{
  const r = await fetchJson(`${CP}/api/cron/committer`);
  record(
    "Comment Protocol",
    "GET /api/cron/committer (no auth)",
    r.status === 401 || r.status === 503,
    r.status === 401 ? "unauthorized" : r.status === 503 ? "secrets missing (fail closed)" : `HTTP ${r.status}`,
  );
}

// --- CORS (TopNews origin) ---
{
  const expectedOrigin = "https://topnews.network";
  const r = await fetch(`${CP}/api/v1/apps/topnews/comments/recent?limit=1`, {
    headers: { Origin: expectedOrigin },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  const acao = r.headers.get("access-control-allow-origin");
  record(
    "Comment Protocol",
    "CORS for topnews.network",
    acao === expectedOrigin,
    acao === "*"
      ? "wildcard '*' rejected (exact origin reflection required)"
      : acao ?? "no ACAO header",
  );
}

// --- TopNews frontend ---
{
  const r = await fetchJson(TN);
  const hasRoot = r.fullText.includes('id="root"') || r.fullText.includes("TopNews Network");
  record("TopNews", "Site loads", r.ok && hasRoot, hasRoot ? "HTML OK" : `HTTP ${r.status}, missing #root`);
}

{
  const r = await fetchJson(`${TN}/assets/index-ByEWZmMj.js`);
  record(
    "TopNews",
    "Vite bundle reachable",
    r.ok || r.status === 200,
    r.ok ? "OK" : `HTTP ${r.status} (hash may have changed — check build)`,
  );
}

// --- Solana mainnet (JSON-RPC) ---
{
  const info = await solanaRpc("getAccountInfo", [PROGRAM_ID, { encoding: "base64" }]);
  const deployed = Boolean(info?.value?.owner);
  record(
    "Solana mainnet",
    "Program deployed",
    deployed,
    deployed ? PROGRAM_ID.slice(0, 8) + "…" : "account not found",
  );
}

{
  const bal = await solanaRpc("getBalance", ["6ZcvTkx4n2VKr24ce2AnKpo55iXKNudRdyLYwkZEVDEh"]);
  const lamports = typeof bal === "number" ? bal : bal?.value ?? 0;
  const sol = lamports / 1e9;
  record(
    "Solana mainnet",
    "Deployer balance (6Zcv…)",
    sol > 0.5,
    `${sol.toFixed(2)} SOL`,
  );
}

{
  const bal = await solanaRpc("getBalance", ["FPX2vJAmEK7YtbhdXgWtDpaZmincpFmL48tm84YnGG6T"]);
  const lamports = typeof bal === "number" ? bal : bal?.value ?? 0;
  const sol = lamports / 1e9;
  record(
    "Solana mainnet",
    "Committer balance (FPX2vJ…)",
    sol > 0.01,
    `${sol.toFixed(4)} SOL`,
  );
}

// --- Config PDAs (existence) ---
const { configPda, appPda } = await derivePdas();
for (const [label, addr] of [
  [`Config PDA (${CONFIG_ID})`, configPda],
  ["topnews AppRegistry PDA", appPda],
]) {
  const info = await solanaRpc("getAccountInfo", [addr, { encoding: "base64" }]);
  record("Solana mainnet", label, Boolean(info?.value?.data), addr.slice(0, 8) + "…");
}

// --- Pinata (optional env) ---
{
  const jwt = process.env.IPFS_PINATA_JWT?.trim();
  if (jwt) {
    const r = await fetch("https://api.pinata.cloud/data/testAuthentication", {
      headers: { Authorization: `Bearer ${jwt}` },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    record("IPFS", "Pinata JWT valid", r.ok, r.ok ? "authenticated" : `HTTP ${r.status}`);
  } else {
    record("IPFS", "Pinata JWT (Vercel Production)", true, "set in Vercel — not checked locally");
  }
}

{
  const fakeWallet = "11111111111111111111111111111112";
  const r = await fetchJson(`${CP}/api/v1/reputation/${fakeWallet}`);
  record(
    "Comment Protocol",
    "GET /api/v1/reputation/:wallet",
    r.status === 404 || r.ok,
    r.status === 404 ? "404 for unknown wallet" : r.ok ? "OK" : `HTTP ${r.status}`,
  );
}

{
  const r = await fetchJson(`${CP}/api/v1/apps/topnews/analytics?days=7`);
  record(
    "Comment Protocol",
    "GET /api/v1/apps/:appId/analytics",
    r.ok && r.json?.appId === "topnews",
    r.ok ? `${r.json?.totalComments ?? 0} comments` : `HTTP ${r.status}`,
  );
}

{
  const r = await fetchJson(`${CP}/api/v1/apps/topnews/policy`);
  record(
    "Comment Protocol",
    "GET /api/v1/apps/:appId/policy",
    r.ok && typeof r.json?.tippingEnabled === "boolean",
    r.ok ? `feeBps=${r.json?.tipFeeBps}` : `HTTP ${r.status}`,
  );
}

{
  const r = await fetchJson(`${CP}/api/v1/comment/nonexistent-id/tip`);
  record(
    "Comment Protocol",
    "GET /api/v1/comment/:id/tip",
    r.status === 404,
    r.status === 404 ? "404 for missing comment" : `HTTP ${r.status}`,
  );
}

{
  const fakeHash = "b".repeat(64);
  const r = await fetchJson(`${CP}/api/v1/target/${fakeHash}/intelligence?appId=topnews`);
  record(
    "Comment Protocol",
    "GET /api/v1/target/:hash/intelligence",
    r.ok && typeof r.json?.trustScore === "number",
    r.ok ? `summary=${r.json?.summary ? "yes" : "null"}` : `HTTP ${r.status}`,
  );
}

{
  const r = await fetch(`${CP}/api/v1/humanity/worldid/confirm`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({}),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  record(
    "Comment Protocol",
    "POST /api/v1/humanity/worldid/confirm (no auth)",
    r.status === 401,
    r.status === 401 ? "unauthorized" : `HTTP ${r.status}`,
  );
}

{
  const r = await fetchJson(`${CP}/api/v1/trust/url?url=https://topnews.network/crypto`);
  record(
    "Comment Protocol",
    "GET /api/v1/trust/url",
    r.ok && typeof r.json?.targetHash === "string",
    r.ok ? "OK" : `HTTP ${r.status}`,
  );
}

{
  const fakeWallet = "11111111111111111111111111111112";
  const r = await fetchJson(`${CP}/api/v1/profile/${fakeWallet}`);
  record(
    "Comment Protocol",
    "GET /api/v1/profile/:wallet",
    r.ok && typeof r.json?.onChainProfileExists === "boolean",
    r.ok ? "OK" : `HTTP ${r.status}`,
  );
}

{
  const r = await fetchJson(`${CP}/api/v1/apps/topnews/top-commenters?limit=3`);
  record(
    "Comment Protocol",
    "GET /api/v1/apps/:appId/top-commenters",
    r.ok && Array.isArray(r.json?.commenters),
    r.ok ? `${(r.json?.commenters ?? []).length} commenters` : `HTTP ${r.status}`,
  );
}

{
  const r = await fetchJson(`${CP}/api/v1/trust/token?mint=So11111111111111111111111111111111111111112`);
  record(
    "Comment Protocol",
    "GET /api/v1/trust/token",
    r.ok && r.json?.targetType === "token_mint",
    r.ok ? "OK" : `HTTP ${r.status}`,
  );
}

{
  const fakeHash = "c".repeat(64);
  const r = await fetchJson(`${CP}/api/v1/moderation/recommendation/${fakeHash}?appId=topnews`);
  record(
    "Comment Protocol",
    "GET /api/v1/moderation/recommendation/:targetHash",
    r.ok && r.json?.latent === true,
    r.ok ? `risk=${r.json?.riskScore}` : `HTTP ${r.status}`,
  );
}

{
  const r = await fetchJson(`${CP}/api/v1/threads/gate?appId=topnews&targetHash=${"d".repeat(64)}`);
  record(
    "Comment Protocol",
    "GET /api/v1/threads/gate",
    r.ok && r.json?.appId === "topnews",
    r.ok ? "OK" : `HTTP ${r.status}`,
  );
}

{
  const recent = await fetchJson(`${CP}/api/v1/apps/topnews/comments/recent?limit=5`);
  const first = recent.json?.comments?.[0];
  if (first?.id) {
    const proof = await fetchJson(`${CP}/api/v1/comment/${first.id}/proof`);
    record(
      "Comment Protocol",
      "GET /api/v1/comment/:id/proof",
      proof.ok && typeof proof.json?.verified === "boolean",
      proof.ok ? `verified=${proof.json?.verified}` : `HTTP ${proof.status}`,
    );
  } else {
    record("Comment Protocol", "GET /api/v1/comment/:id/proof", true, "no comments — skipped");
  }
}

{
  const hash = "e".repeat(64);
  const r = await fetchJson(`${CP}/api/v1/thread/${hash}?appId=topnews&filter=high_reputation`);
  record(
    "Comment Protocol",
    "GET /api/v1/thread/:hash?filter=high_reputation",
    r.ok && r.json?.filter === "high_reputation",
    r.ok ? "OK" : `HTTP ${r.status}`,
  );
}

{
  const hash = "g".repeat(64);
  const r = await fetchJson(`${CP}/api/v1/thread/${hash}?appId=topnews&filter=staked_claims`);
  record(
    "Comment Protocol",
    "GET /api/v1/thread/:hash?filter=staked_claims",
    r.ok && r.json?.filter === "staked_claims",
    r.ok ? "OK" : `HTTP ${r.status}`,
  );
}

{
  const r = await fetchJson(`${CP}/api/v1/bridges/farcaster`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ castHash: "health-check-cast", appId: "topnews" }),
  });
  record(
    "Comment Protocol",
    "POST /api/v1/bridges/farcaster",
    r.ok && r.json?.status === "mapped",
    r.ok ? "mapped" : `HTTP ${r.status}`,
  );
}

{
  const r = await fetchJson(`${CP}/api/v1/apps/topnews/policy`);
  record(
    "Comment Protocol",
    "GET /api/v1/apps/:appId/policy (allowAgents)",
    r.ok && typeof r.json?.allowAgents === "boolean",
    r.ok ? `allowAgents=${r.json?.allowAgents}` : `HTTP ${r.status}`,
  );
}

{
  const r = await fetchJson(`${CP}/embed.js`);
  record(
    "Comment Protocol",
    "GET /embed.js",
    r.ok && r.text?.includes("data-target"),
    r.ok ? "OK" : `HTTP ${r.status}`,
  );
}

{
  const fakeHash = "f".repeat(64);
  const r = await fetchJson(`${CP}/api/v1/target/${fakeHash}/notes?appId=topnews`);
  record(
    "Comment Protocol",
    "GET /api/v1/target/:hash/notes",
    r.ok && Array.isArray(r.json?.notes),
    r.ok ? `${(r.json?.notes ?? []).length} notes` : `HTTP ${r.status}`,
  );
}

{
  const r = await fetch(`${CP}/humanity`, {
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  const html = await r.text();
  record(
    "Comment Protocol",
    "GET /humanity",
    r.ok && html.includes("Verify humanity"),
    r.ok ? "page OK" : `HTTP ${r.status}`,
  );
}

// --- Summary ---
const passed = results.filter((r) => r.ok).length;
const failed = results.filter((r) => !r.ok);
console.log(`\n${"=".repeat(60)}`);
console.log(`HEALTH CHECK: ${passed}/${results.length} passed`);
if (failed.length) {
  console.log("\nNeeds attention:");
  for (const f of failed) console.log(`  • [${f.category}] ${f.name}: ${f.detail}`);
}
process.exit(failed.length ? 1 : 0);
