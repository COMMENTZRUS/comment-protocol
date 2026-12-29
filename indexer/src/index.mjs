#!/usr/bin/env node
/**
 * Comment Protocol — Standalone Open-Source Community Indexer
 *
 * Syncs purely from Solana RPC (SPL Memo v2) + Arweave + IPFS gateways with
 * ZERO dependency on commentprotocol.com or Postgres. Verifies every Ed25519
 * signature, content-addressed commentId, and RFC-6962 Merkle root locally.
 *
 * Usage:
 *   node src/index.mjs             # Start HTTP indexer + Solana/Arweave sync loop
 *   node src/index.mjs --self-test # Run offline end-to-end cryptographic verification test
 */

import http from "node:http";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { generateKeyPairSync, sign as ed25519Sign } from "node:crypto";
import {
  base58Decode,
  base58Encode,
  buildMerkleTree,
  computeContentAddressedCommentId,
  HEX_32_RE,
  leafHashForAction,
  leafHashForComment,
  MAX_BODY_LENGTH,
  merkleProofForLeaf,
  sha256Hex,
  verifyCanonicalComment,
  verifyCanonicalDelete,
  verifyCanonicalModeration,
  verifyCanonicalVote,
  verifyMerkleProof,
} from "./crypto.mjs";
import {
  extractCanonicalExtras,
  IndexerDb,
  openIndexerDb,
  reconstructCanonicalComment,
} from "./db.mjs";

export { IndexerDb, openIndexerDb, reconstructCanonicalComment };

const SOLANA_MEMO_PROGRAM_ID = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
const PORT = Number(process.env.PORT || 8787);
const DATA_DIR = process.env.DATA_DIR || path.resolve(process.cwd(), "data");
const STATE_FILE = path.join(DATA_DIR, "indexer-state.json");
const DB_FILE = process.env.INDEXER_DB_PATH || path.join(DATA_DIR, "indexer.sqlite");
const DEFAULT_SOLANA_RPC_URL = "https://api.mainnet-beta.solana.com";

export function getSolanaRpcUrl() {
  return process.env.SOLANA_RPC_URL?.trim() || DEFAULT_SOLANA_RPC_URL;
}

export function getArweaveGatewayUrl() {
  return (process.env.ARWEAVE_GATEWAY_URL?.trim() || "https://arweave.net").replace(/\/+$/, "");
}

export function getIpfsGatewayUrl() {
  return (
    process.env.IPFS_GATEWAY_URL?.trim() || "https://gateway.pinata.cloud/ipfs"
  ).replace(/\/+$/, "");
}

/**
 * Strips pathnames (QuickNode/Alchemy path tokens), query parameters (Helius `?api-key=...`),
 * hash fragments, and embedded basic-auth credentials from a URL, returning strictly `parsed.origin`
 * before exposing it in `/health`, `/api/v1/stats`, or logs.
 */
export function redactRpcUrl(rawUrl) {
  const trimmed = typeof rawUrl === "string" ? rawUrl.trim() : "";
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    if (parsed.origin && parsed.origin !== "null") {
      return parsed.origin;
    }
    if (parsed.protocol && parsed.host) {
      return `${parsed.protocol}//${parsed.host}`;
    }
    return "[REDACTED]";
  } catch {
    const stripped = trimmed.replace(/\/\/[^/@\s]+@/g, "//");
    const match = stripped.match(/^((?:https?|wss?):\/\/[^/?#\s]+)/i);
    return match ? match[1] : "[REDACTED]";
  }
}

function redactRpcString(raw) {
  return String(raw)
    .replace(/\b((?:https?|wss?):\/\/)([^\s"'<>)\],;]+)/gi, (_match, scheme, rest) => {
      try {
        const parsed = new URL(`${scheme}${rest}`);
        const origin =
          parsed.origin && parsed.origin !== "null"
            ? parsed.origin
            : `${parsed.protocol}//${parsed.host}`;
        const hasSecretParts =
          Boolean(parsed.username || parsed.password || parsed.search || parsed.hash) ||
          (parsed.pathname && parsed.pathname !== "/");
        return hasSecretParts ? `${origin}/[REDACTED]` : origin;
      } catch {
        const noUserinfo = rest.replace(/^[^/@\s]+@/, "");
        const hostOnly = noUserinfo.replace(/[/?#].*$/, "");
        return hostOnly ? `${scheme}${hostOnly}/[REDACTED]` : `${scheme}[REDACTED]`;
      }
    })
    .replace(/([?&]api[-_]?key=)[^&\s"'<>]+/gi, "$1[REDACTED]")
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[REDACTED]");
}

/**
 * Redacts embedded `http(s)://` and `ws(s)://` credentials, path tokens, query/hash params,
 * `api-key` params, and recursively redacts `err.cause` chains from error objects/strings.
 */
export function redactRpcError(err, maxDepth = 4) {
  if (err === null || err === undefined) return String(err);
  const parts = [];
  const seen = new Set();
  let cur = err;
  let depth = 0;
  while (cur !== undefined && cur !== null && depth <= maxDepth) {
    if (typeof cur === "object") {
      if (seen.has(cur)) break;
      seen.add(cur);
    }
    const rawMsg =
      cur instanceof Error
        ? cur.message || cur.name || "Error"
        : typeof cur === "object" && "message" in cur && typeof cur.message === "string"
          ? cur.message
          : String(cur);
    const redacted = redactRpcString(rawMsg);
    if (redacted) parts.push(redacted);
    if (typeof cur === "object" && "cause" in cur && cur.cause !== undefined && cur.cause !== null) {
      cur = cur.cause;
      depth += 1;
    } else {
      break;
    }
  }
  if (parts.length === 0) return "Unknown error";
  return parts.join(" (cause: ") + ")".repeat(parts.length - 1);
}
const SYNC_INTERVAL_MS = Math.max(
  15_000,
  Number(process.env.SYNC_INTERVAL_MS || 60_000),
);
const DEFAULT_WATCH_ADDRESSES = (
  process.env.SOLANA_WATCH_ADDRESSES ||
  "4gABtW8PD8chWvGgW32KxHMPF3L4rv2qqSRUFY96XSet"
)
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

const CONFIGURED_COMMITTER_ADDRESSES = (
  process.env.SOLANA_COMMITTER_ADDRESSES || ""
)
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

const COMMITTER_ADDRESSES =
  CONFIGURED_COMMITTER_ADDRESSES.length > 0
    ? CONFIGURED_COMMITTER_ADDRESSES
    : DEFAULT_WATCH_ADDRESSES;

const COMMITTER_ADDRESS_SET = new Set(COMMITTER_ADDRESSES);

// Watch both configured inbox/watch addresses and any explicit committer addresses
const WATCH_ADDRESSES = Array.from(
  new Set([...DEFAULT_WATCH_ADDRESSES, ...CONFIGURED_COMMITTER_ADDRESSES]),
);

export const MAX_DA_BYTES = 2 * 1024 * 1024; // 2 MB default for manifests/bundles/receipts
export const MAX_COMMENT_BYTES = 16 * 1024; // 16 KB hard cap for single comments
export const MAX_RPC_RESPONSE_BYTES = 10 * 1024 * 1024; // 10 MiB cap for Solana JSON-RPC responses
export const MAX_SEEN_TXS = 50_000;
export const MAX_ORPHAN_VOTES = 10_000;
export const MAX_TX_RETRIES = 5;
const MAX_RETRY_ENTRIES = 5_000;
const SEEN_TX_SLOT_BUFFER = 64;
const PERMANENT_DA_HTTP_STATUSES = new Set([400, 404, 410]);
export const SYNTHETIC_CID_RE = /^bafy[a-f0-9]{56,}$/;
const VALID_ARWEAVE_TX_RE = /^[A-Za-z0-9_-]{43}$/;
const VALID_IPFS_CID_RE = /^[a-zA-Z0-9]{16,128}$/;
const SIG_PAGE_LIMIT = 100;
const MAX_SIG_PAGES = 10;

// Non-serialized per-state targetHash -> Set<commentId> index for O(thread) queries (in-memory mode)
const TARGET_INDEXES = new WeakMap();
// Optional SQLite WAL backing store attached to persistent runtime states
const STATE_DBS = new WeakMap();
// Per-state set of comment IDs needing incremental score recomputation
const STATE_DIRTY_COMMENT_IDS = new WeakMap();
// Per-state persistence dirty flag — prevents idle poll ticks from rewriting disk/WAL
const STATE_PERSIST_DIRTY = new WeakMap();

export function getStateDb(state) {
  return state && typeof state === "object" ? STATE_DBS.get(state) ?? null : null;
}

function markStatePersistDirty(state) {
  if (state && typeof state === "object") {
    STATE_PERSIST_DIRTY.set(state, true);
  }
}

function trackDirtyCommentId(state, commentId) {
  if (!state || typeof state !== "object" || !commentId) return;
  let dirtySet = STATE_DIRTY_COMMENT_IDS.get(state);
  if (!dirtySet) {
    dirtySet = new Set();
    STATE_DIRTY_COMMENT_IDS.set(state, dirtySet);
  }
  dirtySet.add(commentId);
}

function indexCommentTarget(state, commentId, targetHash) {
  let idx = TARGET_INDEXES.get(state);
  if (!idx) return;
  let bucket = idx.get(targetHash);
  if (!bucket) {
    bucket = new Set();
    idx.set(targetHash, bucket);
  }
  bucket.add(commentId);
}

function getTargetIndex(state) {
  let idx = TARGET_INDEXES.get(state);
  if (!idx) {
    idx = new Map();
    for (const key of Object.keys(state.comments)) {
      const c = state.comments[key];
      if (!c || typeof c.targetHash !== "string") continue;
      let bucket = idx.get(c.targetHash);
      if (!bucket) {
        bucket = new Set();
        idx.set(c.targetHash, bucket);
      }
      bucket.add(key);
    }
    TARGET_INDEXES.set(state, idx);
  }
  return idx;
}

export function createEmptyState() {
  return {
    version: 1,
    lastSyncAt: null,
    cursors: {},
    lastSlots: {},
    paginationTokens: {}, // addr -> { slot, filterSlot, paginationToken }
    retryCounts: {}, // txSig -> consecutive transient failure count
    seenTxs: {}, // txSig -> { slot, ts } (or legacy numeric ts)
    comments: {}, // commentId -> CommentRecord
    votes: {}, // `${voter}:${commentId}` -> VoteRecord
    deletes: {}, // commentId -> DeleteRecord
    moderations: {}, // commentId -> latest ModerationRecord
    batches: {}, // merkleRoot -> BatchRecord
    receipts: [], // DailyTallyReceipt summaries
  };
}

/**
 * Creates a lightweight SQLite WAL-backed state handle. Entity tables live in
 * SQLite on disk and are queried on demand so V8 heap stays flat (<100 MB even
 * at 500k+ comments) while preserving the exact state interface for callers.
 */
export function createSqliteState(dbOrPath, options = {}) {
  const db =
    dbOrPath instanceof IndexerDb
      ? dbOrPath
      : openIndexerDb(dbOrPath, options);
  const meta = db.loadSyncMetadata();
  const state = {
    version: meta.version || 1,
    lastSyncAt: meta.lastSyncAt,
    cursors: meta.cursors,
    lastSlots: meta.lastSlots,
    paginationTokens: meta.paginationTokens,
    retryCounts: {},
    seenTxs: {},
    comments: {},
    votes: {},
    deletes: {},
    moderations: {},
    batches: {},
    receipts: [],
  };
  STATE_DBS.set(state, db);
  STATE_DIRTY_COMMENT_IDS.set(state, new Set());
  STATE_PERSIST_DIRTY.set(state, false);
  return state;
}

export function loadState(dbPath = DB_FILE, legacyJsonPath = STATE_FILE) {
  const db = openIndexerDb(dbPath, { legacyJsonPath });
  return createSqliteState(db);
}

export async function saveState(state, { force = false, stateFile = STATE_FILE } = {}) {
  const db = getStateDb(state);
  if (db) {
    if (!force && !STATE_PERSIST_DIRTY.get(state)) {
      return false;
    }
    db.saveSyncMetadata({
      cursors: state.cursors,
      lastSlots: state.lastSlots,
      paginationTokens: state.paginationTokens,
      lastSyncAt: state.lastSyncAt,
    });
    STATE_PERSIST_DIRTY.set(state, false);
    return true;
  }
  if (!force && !STATE_PERSIST_DIRTY.get(state)) {
    return false;
  }
  await fsp.mkdir(path.dirname(stateFile), { recursive: true });
  const tmp = `${stateFile}.${process.pid}.${Date.now()}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(state), "utf8");
  await fsp.rename(tmp, stateFile);
  STATE_PERSIST_DIRTY.set(state, false);
  return true;
}

export function saveStateSync(state, { force = false, stateFile = STATE_FILE } = {}) {
  const db = getStateDb(state);
  if (db) {
    if (!force && !STATE_PERSIST_DIRTY.get(state)) {
      return false;
    }
    db.saveSyncMetadata({
      cursors: state.cursors,
      lastSlots: state.lastSlots,
      paginationTokens: state.paginationTokens,
      lastSyncAt: state.lastSyncAt,
    });
    STATE_PERSIST_DIRTY.set(state, false);
    return true;
  }
  if (!force && !STATE_PERSIST_DIRTY.get(state)) {
    return false;
  }
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  const tmp = `${stateFile}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state), "utf8");
  fs.renameSync(tmp, stateFile);
  STATE_PERSIST_DIRTY.set(state, false);
  return true;
}

export function pruneSeenTxs(state, maxEntries = MAX_SEEN_TXS) {
  if (!state || typeof state !== "object") return 0;

  // Determine the lowest tracked slot across lastSlots and any in-flight paginationTokens
  let minTrackedSlot = Infinity;
  if (state.lastSlots && typeof state.lastSlots === "object") {
    for (const val of Object.values(state.lastSlots)) {
      if (typeof val === "number" && Number.isFinite(val) && val < minTrackedSlot) {
        minTrackedSlot = val;
      }
    }
  }
  if (state.paginationTokens && typeof state.paginationTokens === "object") {
    for (const entry of Object.values(state.paginationTokens)) {
      if (!entry || typeof entry !== "object") continue;
      for (const candidate of [entry.slot, entry.filterSlot]) {
        if (typeof candidate === "number" && Number.isFinite(candidate) && candidate < minTrackedSlot) {
          minTrackedSlot = candidate;
        }
      }
    }
  }

  const cutoffSlot = Number.isFinite(minTrackedSlot)
    ? minTrackedSlot - SEEN_TX_SLOT_BUFFER
    : NaN;

  const db = getStateDb(state);
  if (db) {
    const removed = db.pruneSeenTxs(cutoffSlot, maxEntries);
    if (removed > 0) markStatePersistDirty(state);
    return removed;
  }

  if (!state.seenTxs || typeof state.seenTxs !== "object") return 0;
  let removed = 0;

  if (Number.isFinite(cutoffSlot)) {
    for (const key of Object.keys(state.seenTxs)) {
      const entry = state.seenTxs[key];
      if (entry && typeof entry === "object" && typeof entry.slot === "number" && entry.slot < cutoffSlot) {
        delete state.seenTxs[key];
        removed += 1;
      }
    }
  }

  const remainingKeys = Object.keys(state.seenTxs);
  if (remainingKeys.length > maxEntries) {
    const sortable = remainingKeys.map((key) => {
      const entry = state.seenTxs[key];
      const slot =
        entry && typeof entry === "object" && typeof entry.slot === "number"
          ? entry.slot
          : -1;
      const ts =
        entry && typeof entry === "object" && typeof entry.ts === "number"
          ? entry.ts
          : typeof entry === "number"
            ? entry
            : 0;
      return { key, slot, ts };
    });
    sortable.sort((a, b) => (a.slot !== b.slot ? a.slot - b.slot : a.ts - b.ts));
    const excess = remainingKeys.length - maxEntries;
    for (let i = 0; i < excess; i++) {
      delete state.seenTxs[sortable[i].key];
      removed += 1;
    }
  }

  if (removed > 0) markStatePersistDirty(state);
  return removed;
}

async function readResponseTextWithLimit(res, maxBytes) {
  const contentLengthHeader = res.headers?.get?.("content-length") ?? null;
  if (contentLengthHeader !== null) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel().catch(() => {});
      const err = new Error(`Response exceeded max size of ${maxBytes} bytes`);
      err.code = "RESPONSE_TOO_LARGE";
      throw err;
    }
  }
  if (res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(() => {});
            const err = new Error(`Response exceeded max size of ${maxBytes} bytes`);
            err.code = "RESPONSE_TOO_LARGE";
            throw err;
          }
          chunks.push(value);
        }
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks, total).toString("utf8");
  }
  const text = await res.text();
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    const err = new Error(`Response exceeded max size of ${maxBytes} bytes`);
    err.code = "RESPONSE_TOO_LARGE";
    throw err;
  }
  return text;
}

/**
 * Fetches JSON with bounded response bytes and distinguishes permanent failures
 * (HTTP 400/404/410, oversized payload, malformed JSON) from transient failures
 * (HTTP 429/5xx, timeouts, network/stream errors).
 */
export async function fetchJsonWithStatus(
  url,
  timeoutMs = 12_000,
  maxBytes = MAX_DA_BYTES,
) {
  let res;
  try {
    res = await fetch(url, {
      headers: { Accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    return { status: "transient", reason: redactRpcError(err) };
  }

  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    if (PERMANENT_DA_HTTP_STATUSES.has(res.status)) {
      return { status: "permanent", httpStatus: res.status, reason: `HTTP ${res.status}` };
    }
    return { status: "transient", httpStatus: res.status, reason: `HTTP ${res.status}` };
  }

  let text;
  try {
    text = await readResponseTextWithLimit(res, maxBytes);
  } catch (err) {
    if (err && typeof err === "object" && err.code === "RESPONSE_TOO_LARGE") {
      return { status: "permanent", reason: "oversized" };
    }
    return { status: "transient", reason: redactRpcError(err) };
  }

  try {
    const data = JSON.parse(text);
    return { status: "ok", data };
  } catch {
    return { status: "permanent", reason: "malformed_json" };
  }
}

export async function fetchJsonWithTimeout(
  url,
  timeoutMs = 12_000,
  maxBytes = MAX_DA_BYTES,
) {
  const result = await fetchJsonWithStatus(url, timeoutMs, maxBytes);
  return result.status === "ok" ? result.data : null;
}

export async function fetchProtocolArtifact({ arweaveTxId, ipfsCid, maxBytes = MAX_DA_BYTES }) {
  let attempted = 0;
  let hadTransient = false;

  if (typeof arweaveTxId === "string" && VALID_ARWEAVE_TX_RE.test(arweaveTxId)) {
    attempted += 1;
    const fromAr = await fetchJsonWithStatus(
      `${getArweaveGatewayUrl()}/${arweaveTxId}`,
      12_000,
      maxBytes,
    );
    if (fromAr.status === "ok" && fromAr.data !== null && fromAr.data !== undefined) {
      return { status: "ok", data: fromAr.data, daSource: "arweave" };
    }
    if (fromAr.status === "transient") {
      hadTransient = true;
    }
  }

  if (
    typeof ipfsCid === "string" &&
    !SYNTHETIC_CID_RE.test(ipfsCid) &&
    VALID_IPFS_CID_RE.test(ipfsCid)
  ) {
    attempted += 1;
    const fromIpfs = await fetchJsonWithStatus(
      `${getIpfsGatewayUrl()}/${ipfsCid}`,
      12_000,
      maxBytes,
    );
    if (fromIpfs.status === "ok" && fromIpfs.data !== null && fromIpfs.data !== undefined) {
      return { status: "ok", data: fromIpfs.data, daSource: "ipfs" };
    }
    if (fromIpfs.status === "transient") {
      hadTransient = true;
    }
  }

  if (attempted === 0) {
    return { status: "permanent", reason: "no_valid_da_pointer" };
  }
  return hadTransient
    ? { status: "transient", reason: "da_transient_failure" }
    : { status: "permanent", reason: "da_permanent_failure" };
}

async function solanaRpc(method, params) {
  const rpcUrl = getSolanaRpcUrl();
  let res;
  try {
    res = await fetch(rpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      redirect: "error",
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    throw new Error(`Solana RPC request failed (${redactRpcUrl(rpcUrl)}): ${redactRpcError(err)}`);
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`Solana RPC HTTP ${res.status} (${redactRpcUrl(rpcUrl)})`);
  }
  let body;
  try {
    const text = await readResponseTextWithLimit(res, MAX_RPC_RESPONSE_BYTES);
    body = JSON.parse(text);
  } catch (err) {
    throw new Error(
      `Solana RPC response decode failed (${redactRpcUrl(rpcUrl)}): ${redactRpcError(err)}`,
    );
  }
  if (!body || typeof body !== "object") {
    throw new Error(`Solana RPC invalid JSON body (${redactRpcUrl(rpcUrl)})`);
  }
  if (body.error) {
    const rpcErr = new Error(
      `Solana RPC error: ${redactRpcError(body.error.message ?? "unknown")}`,
    );
    rpcErr.rpcCode = body.error.code;
    throw rpcErr;
  }
  return body.result;
}

export function extractSignersFromRpcTx(txResult) {
  if (!txResult || txResult?.meta?.err) return [];
  const msg = txResult?.transaction?.message;
  if (!msg || !Array.isArray(msg.accountKeys)) return [];
  const signers = [];
  const numReq = msg.header?.numRequiredSignatures;
  for (let i = 0; i < msg.accountKeys.length; i++) {
    const entry = msg.accountKeys[i];
    if (typeof entry === "string") {
      if (typeof numReq === "number" ? i < numReq : i === 0) {
        signers.push(entry);
      }
    } else if (entry && typeof entry.pubkey === "string" && entry.signer === true) {
      signers.push(entry.pubkey);
    }
  }
  return signers;
}

function extractMemoFromInstruction(ix, keys) {
  if (!ix || typeof ix !== "object") return null;
  const programId =
    ix.programId ||
    (typeof ix.programIdIndex === "number" ? keys[ix.programIdIndex] : null);
  if (programId !== SOLANA_MEMO_PROGRAM_ID) return null;
  if (typeof ix.parsed === "string") {
    return ix.parsed;
  }
  if (typeof ix.data === "string") {
    try {
      return base58Decode(ix.data).toString("utf8");
    } catch {
      return null;
    }
  }
  return null;
}

export function extractMemosFromRpcTx(txResult) {
  const out = [];
  if (!txResult || txResult?.meta?.err) return out;
  const msg = txResult?.transaction?.message;
  if (!msg) return out;

  const baseKeys = (msg.accountKeys || []).map((k) =>
    typeof k === "string" ? k : k?.pubkey,
  );
  const loadedWritable = (txResult?.meta?.loadedAddresses?.writable || []).map((k) =>
    typeof k === "string" ? k : k?.pubkey,
  );
  const loadedReadonly = (txResult?.meta?.loadedAddresses?.readonly || []).map((k) =>
    typeof k === "string" ? k : k?.pubkey,
  );
  const keys = [...baseKeys, ...loadedWritable, ...loadedReadonly];

  for (const ix of msg.instructions || []) {
    const parsed = extractMemoFromInstruction(ix, keys);
    if (parsed !== null) out.push(parsed);
  }

  for (const innerGroup of txResult?.meta?.innerInstructions || []) {
    for (const ix of innerGroup?.instructions || []) {
      const parsed = extractMemoFromInstruction(ix, keys);
      if (parsed !== null) out.push(parsed);
    }
  }

  return out;
}

export function compareActionOrder(a, b) {
  const tsA = Date.parse(a.created_at);
  const tsB = Date.parse(b.created_at);
  if (tsA !== tsB) return tsA < tsB ? -1 : 1;
  if (a.nonce !== b.nonce) return a.nonce < b.nonce ? -1 : 1;
  const valA = String(a.value ?? a.action ?? "");
  const valB = String(b.value ?? b.action ?? "");
  if (valA !== valB) return valA < valB ? -1 : 1;
  if (a.signature !== b.signature) return a.signature < b.signature ? -1 : 1;
  return 0;
}

export function getDirtyCommentIdsCount(state) {
  const dirtySet = state && typeof state === "object" ? STATE_DIRTY_COMMENT_IDS.get(state) : null;
  return dirtySet ? dirtySet.size : 0;
}

export function flushDirtyCommentScores(state) {
  const db = getStateDb(state);
  const dirtySet = state && typeof state === "object" ? STATE_DIRTY_COMMENT_IDS.get(state) : null;
  if (!db || !dirtySet || dirtySet.size === 0) return 0;
  const ids = new Set(dirtySet);
  recomputeCommentScores(state, ids);
  return ids.size;
}

export function recomputeCommentScores(state, commentIds = null) {
  const db = getStateDb(state);
  const dirtySet = state && typeof state === "object" ? STATE_DIRTY_COMMENT_IDS.get(state) : null;
  if (db) {
    db.recomputeCommentScores(commentIds);
    if (dirtySet) {
      if (commentIds && commentIds.size > 0) {
        for (const id of commentIds) {
          dirtySet.delete(id);
        }
      } else {
        dirtySet.clear();
      }
    }
    return;
  }
  for (const id of Object.keys(state.comments)) {
    const c = state.comments[id];
    c.upvotes = 0;
    c.downvotes = 0;
    c.score = 1;
  }
  for (const key of Object.keys(state.votes)) {
    const v = state.votes[key];
    if (!v || typeof v.comment_id !== "string") continue;
    if (!Object.hasOwn(state.comments, v.comment_id)) continue;
    const c = state.comments[v.comment_id];
    if (!c) continue;
    if (v.voter === c.authorWallet) continue;
    if (!c.cidHash || v.comment_cid_hash !== c.cidHash) continue;
    if (v.value === 1) {
      c.upvotes += 1;
      c.score += 1;
    } else if (v.value === -1) {
      c.downvotes += 1;
      c.score -= 1;
    }
  }
  if (dirtySet) {
    if (commentIds && commentIds.size > 0) {
      for (const id of commentIds) dirtySet.delete(id);
    } else {
      dirtySet.clear();
    }
  }
}

function applyStoredActionsToComment(state, c) {
  const db = getStateDb(state);
  const del = db
    ? db.getDelete(c.id)
    : state.deletes && Object.hasOwn(state.deletes, c.id)
      ? state.deletes[c.id]
      : null;
  if (del) {
    if (
      del.author === c.authorWallet &&
      c.cidHash &&
      del.comment_cid_hash === c.cidHash
    ) {
      c.deleted = true;
      c.hidden = true;
      c.deletedAt = del.created_at;
      c.deleteSignature = del.signature;
    }
  }
  const mod = db
    ? db.getModeration(c.id)
    : state.moderations && Object.hasOwn(state.moderations, c.id)
      ? state.moderations[c.id]
      : null;
  if (mod) {
    if (mod.action === "hide") {
      c.hidden = true;
    } else if (mod.action === "unhide" && !c.deleted) {
      c.hidden = false;
    } else if (mod.action === "warn") {
      c.warned = true;
    }
    c.moderationAction = mod.action;
  }
}

export function ingestVerifiedComment(state, comment, meta = {}) {
  if (!verifyCanonicalComment(comment)) return { ok: false, reason: "bad_sig" };
  const computedId = computeContentAddressedCommentId(comment);
  const id = meta.commentId || computedId;
  if (HEX_32_RE.test(id) && id !== computedId) {
    return { ok: false, reason: "content_id_mismatch" };
  }

  const db = getStateDb(state);
  const existing = db
    ? db.getComment(id)
    : Object.hasOwn(state.comments, id)
      ? state.comments[id]
      : null;
  const alreadyCommitted = Boolean(
    existing &&
      (existing.verifiedOnChain || existing.commitTxSignature || existing.merkleRoot),
  );

  // Never allow permissionless force-include to touch an already-committed comment
  if (alreadyCommitted && meta.source === "solana_force_include") {
    return { ok: false, reason: "already_committed" };
  }

  // Never allow overwriting immutable commitment metadata on an already-committed comment
  const appId = alreadyCommitted
    ? existing.appId
    : meta.appId || existing?.appId || "extension";
  const cid =
    alreadyCommitted && existing.cid
      ? existing.cid
      : meta.cid || existing?.cid || "";
  const cidHash =
    alreadyCommitted && existing.cidHash
      ? existing.cidHash
      : meta.cidHash || (cid ? sha256Hex(cid) : existing?.cidHash || "");
  const merkleRoot =
    alreadyCommitted && existing.merkleRoot
      ? existing.merkleRoot
      : meta.merkleRoot ?? existing?.merkleRoot ?? null;
  const merkleProof =
    alreadyCommitted && existing.merkleProof
      ? existing.merkleProof
      : meta.merkleProof ?? existing?.merkleProof ?? null;
  const commitTxSignature =
    alreadyCommitted && existing.commitTxSignature
      ? existing.commitTxSignature
      : meta.commitTxSignature ?? existing?.commitTxSignature ?? null;
  const leafIndex =
    alreadyCommitted && existing.merkleRoot
      ? existing.leafIndex
      : meta.leafIndex ?? existing?.leafIndex ?? null;
  const leafHash =
    alreadyCommitted && existing.merkleRoot
      ? existing.leafHash
      : meta.leafHash ?? existing?.leafHash ?? null;
  const onChainBatchId =
    alreadyCommitted && existing.onChainBatchId
      ? existing.onChainBatchId
      : meta.onChainBatchId ?? existing?.onChainBatchId ?? null;
  const manifestCid =
    alreadyCommitted && existing.manifestCid
      ? existing.manifestCid
      : meta.manifestCid ?? existing?.manifestCid ?? null;
  const treeId =
    alreadyCommitted && existing.treeId
      ? existing.treeId
      : meta.treeId ?? existing?.treeId ?? null;

  // Compact record without duplicating the raw `object` payload in RAM or SQLite;
  // `/proof` reconstructs the canonical `comment.v1` object losslessly on demand.
  const record = {
    id,
    appId,
    targetHash: comment.target_hash,
    targetType: comment.target?.type !== undefined ? comment.target.type : "url",
    targetId: comment.target?.id !== undefined ? comment.target.id : "",
    authorWallet: comment.author,
    authorUsername: null,
    parentId: comment.parent !== undefined ? comment.parent : null,
    body: comment.body,
    bodyFormat: comment.body_format !== undefined ? comment.body_format : "plain_text",
    cid,
    cidHash,
    signature: comment.signature,
    nonce: comment.nonce,
    client: comment.client,
    signedCreatedAt: comment.created_at,
    createdAt: comment.created_at,
    contentAddressed: id === computedId,
    commitmentStatus: merkleRoot || commitTxSignature ? "committed" : existing?.commitmentStatus || "indexed",
    verifiedOnChain: Boolean(commitTxSignature),
    onChainBatchId,
    commitTxSignature,
    manifestCid,
    treeId,
    leafIndex,
    leafHash,
    merkleRoot,
    merkleProof,
    arweaveTxId: existing?.arweaveTxId ?? meta.arweaveTxId ?? null,
    source: existing?.source ?? meta.source ?? "solana_anchor",
    forceIncludeTxSig: existing?.forceIncludeTxSig ?? meta.forceIncludeTxSig ?? null,
    score: existing?.score ?? 1,
    upvotes: existing?.upvotes ?? 0,
    downvotes: existing?.downvotes ?? 0,
    deleted: existing?.deleted ?? false,
    hidden: existing?.hidden ?? false,
    warned: existing?.warned ?? false,
    deletedAt: existing?.deletedAt ?? null,
    deleteSignature: existing?.deleteSignature ?? null,
    moderationAction: existing?.moderationAction ?? null,
    authorHumanityTier: 0,
    authorReputation: 0,
    commentKind: comment.comment_kind !== undefined ? comment.comment_kind : "human",
    agentDid: comment.agent_did !== undefined ? comment.agent_did : null,
    hasActiveStake: false,
    categoryTag: null,
  };

  const canonicalExtras = existing?._canonicalExtras ?? extractCanonicalExtras(comment);
  if (canonicalExtras) {
    record._canonicalExtras = canonicalExtras;
  }

  applyStoredActionsToComment(state, record);
  if (db) {
    db.transaction(() => {
      db.upsertComment(record);
      if (meta.source === "solana_force_include" && (meta.forceIncludeTxSig || commitTxSignature)) {
        const txSig = meta.forceIncludeTxSig || commitTxSignature;
        db.recordForceInclude({
          txSignature: txSig,
          kind: "fc",
          entityId: id,
          appId,
          arweaveTxId: record.arweaveTxId,
          ipfsCid: cid || null,
        });
        db.recordAnchor({
          txSignature: txSig,
          kind: "fc",
          appId,
          arweaveTxId: record.arweaveTxId,
          ipfsCid: cid || null,
        });
      }
    });
    trackDirtyCommentId(state, id);
  } else {
    state.comments[id] = record;
    indexCommentTarget(state, id, record.targetHash);
  }
  markStatePersistDirty(state);
  return { ok: true, id };
}

export function ingestVerifiedVote(state, vote, meta = {}) {
  if (!verifyCanonicalVote(vote)) return { ok: false, reason: "bad_vote_sig" };
  if (!HEX_32_RE.test(vote.comment_cid_hash)) {
    return { ok: false, reason: "bad_cid_hash" };
  }
  const db = getStateDb(state);
  const existingComment = db
    ? db.getComment(vote.comment_id)
    : Object.hasOwn(state.comments, vote.comment_id)
      ? state.comments[vote.comment_id]
      : null;
  const hasComment = Boolean(existingComment);
  if (hasComment) {
    if (vote.voter === existingComment.authorWallet) {
      return { ok: false, reason: "self_vote" };
    }
    if (existingComment.cidHash && vote.comment_cid_hash !== existingComment.cidHash) {
      return { ok: false, reason: "cid_hash_mismatch" };
    }
  }
  const key = `${vote.voter}:${vote.comment_id}`;
  const prev = db
    ? db.getVote(key)
    : Object.hasOwn(state.votes, key)
      ? state.votes[key]
      : null;
  if (prev && compareActionOrder(vote, prev) <= 0) {
    return { ok: false, reason: "stale_vote" };
  }
  if (!hasComment && !prev) {
    const maxOrphanVotes =
      typeof meta.maxOrphanVotes === "number" &&
      Number.isFinite(meta.maxOrphanVotes) &&
      meta.maxOrphanVotes >= 0
        ? meta.maxOrphanVotes
        : MAX_ORPHAN_VOTES;
    if (db) {
      if (maxOrphanVotes === 0 || db.countOrphanVotesCapped(maxOrphanVotes) >= maxOrphanVotes) {
        return { ok: false, reason: "orphan_vote_cap_reached" };
      }
    } else {
      const voteKeys = Object.keys(state.votes);
      if (voteKeys.length >= maxOrphanVotes) {
        let orphanCount = 0;
        for (const existingKey of voteKeys) {
          const existingVote = state.votes[existingKey];
          if (existingVote && !Object.hasOwn(state.comments, existingVote.comment_id)) {
            orphanCount += 1;
            if (orphanCount >= maxOrphanVotes) {
              return { ok: false, reason: "orphan_vote_cap_reached" };
            }
          }
        }
      }
    }
  }
  const voteRecord = {
    ...vote,
    source: meta.source || "solana_anchor",
    commitTxSignature: meta.commitTxSignature || null,
    arweaveTxId: meta.arweaveTxId || null,
  };
  if (db) {
    db.transaction(() => {
      db.upsertVote(key, voteRecord);
      if (meta.source === "solana_force_include" && meta.commitTxSignature) {
        db.recordForceInclude({
          txSignature: meta.commitTxSignature,
          kind: "fv",
          entityId: key,
        });
        db.recordAnchor({
          txSignature: meta.commitTxSignature,
          kind: "fv",
        });
      }
    });
    trackDirtyCommentId(state, vote.comment_id);
  } else {
    state.votes[key] = voteRecord;
  }
  markStatePersistDirty(state);
  return { ok: true, key };
}

export function ingestVerifiedDelete(state, del, meta = {}) {
  if (!verifyCanonicalDelete(del)) return { ok: false, reason: "bad_delete_sig" };
  if (!HEX_32_RE.test(del.comment_cid_hash)) {
    return { ok: false, reason: "bad_cid_hash" };
  }
  const db = getStateDb(state);
  if (!db && !state.deletes) state.deletes = {};

  const comment = db
    ? db.getComment(del.comment_id)
    : Object.hasOwn(state.comments, del.comment_id)
      ? state.comments[del.comment_id]
      : null;

  if (comment) {
    if (del.author !== comment.authorWallet) {
      return { ok: false, reason: "author_mismatch" };
    }
    if (!comment.cidHash || del.comment_cid_hash !== comment.cidHash) {
      return { ok: false, reason: "cid_hash_mismatch" };
    }
  }

  // L-9: Check action ordering BEFORE mutating comment deletion metadata or flipping persist dirty.
  const prev = db
    ? db.getDelete(del.comment_id)
    : Object.hasOwn(state.deletes, del.comment_id)
      ? state.deletes[del.comment_id]
      : null;
  if (prev && compareActionOrder(del, prev) <= 0) {
    return { ok: false, reason: "stale_delete" };
  }

  const delRecord = {
    ...del,
    source: meta.source || "solana_action_batch",
    commitTxSignature: meta.commitTxSignature || null,
    arweaveTxId: meta.arweaveTxId || null,
  };
  if (db) {
    db.transaction(() => {
      db.upsertDelete(del.comment_id, delRecord);
      if (comment) {
        db.markCommentDeleted(del.comment_id, del.created_at, del.signature);
      }
    });
  } else {
    state.deletes[del.comment_id] = delRecord;
    if (comment) {
      comment.deleted = true;
      comment.hidden = true;
      comment.deletedAt = del.created_at;
      comment.deleteSignature = del.signature;
    }
  }
  markStatePersistDirty(state);
  return { ok: true, commentId: del.comment_id };
}

export function ingestVerifiedModeration(state, mod, meta = {}) {
  if (!verifyCanonicalModeration(mod)) return { ok: false, reason: "bad_mod_sig" };
  const db = getStateDb(state);
  if (!db && !state.moderations) state.moderations = {};

  const prev = db
    ? db.getModeration(mod.comment_id)
    : Object.hasOwn(state.moderations, mod.comment_id)
      ? state.moderations[mod.comment_id]
      : null;
  if (prev && compareActionOrder(mod, prev) <= 0) {
    return { ok: false, reason: "stale_moderation" };
  }

  const modRecord = {
    ...mod,
    source: meta.source || "solana_action_batch",
    commitTxSignature: meta.commitTxSignature || null,
    arweaveTxId: meta.arweaveTxId || null,
  };
  const comment = db
    ? db.getComment(mod.comment_id)
    : Object.hasOwn(state.comments, mod.comment_id)
      ? state.comments[mod.comment_id]
      : null;

  const computeModFlags = (c) => {
    let nextHidden = Boolean(c.hidden);
    let nextWarned = Boolean(c.warned);
    if (mod.action === "hide") {
      nextHidden = true;
    } else if (mod.action === "unhide" && !c.deleted) {
      nextHidden = false;
    } else if (mod.action === "warn") {
      nextWarned = true;
    }
    return { nextHidden, nextWarned };
  };

  if (db) {
    db.transaction(() => {
      db.upsertModeration(mod.comment_id, modRecord);
      if (comment) {
        const { nextHidden, nextWarned } = computeModFlags(comment);
        db.updateCommentModeration(mod.comment_id, nextHidden, nextWarned, mod.action);
      }
    });
  } else {
    state.moderations[mod.comment_id] = modRecord;
    if (comment) {
      const { nextHidden, nextWarned } = computeModFlags(comment);
      comment.hidden = nextHidden;
      comment.warned = nextWarned;
      comment.moderationAction = mod.action;
    }
  }

  markStatePersistDirty(state);
  return { ok: true, commentId: mod.comment_id, action: mod.action };
}

function isAuthorizedCommitter(options = {}) {
  const allowSet = options.committerAddresses
    ? new Set(options.committerAddresses)
    : COMMITTER_ADDRESS_SET;
  const signers = Array.isArray(options.signers) ? options.signers : [];
  return signers.some((s) => typeof s === "string" && allowSet.has(s));
}

function isTransientDaFailure(artifact) {
  if (artifact && typeof artifact === "object" && artifact.status === "permanent") {
    return false;
  }
  if (artifact && typeof artifact === "object" && artifact.status === "transient") {
    return true;
  }
  // Legacy custom fetchers returning `null` default to transient
  return true;
}

export async function processProtocolMemo(
  state,
  memoText,
  txSig,
  fetcher = fetchProtocolArtifact,
  options = {},
) {
  let memo;
  try {
    memo = JSON.parse(memoText);
  } catch {
    return { kind: "ignored" };
  }
  if (!memo || typeof memo !== "object" || memo.p !== "comment-protocol" || memo.v !== 1) {
    return { kind: "ignored" };
  }
  const deferRescore = Boolean(options.deferRescore);

  // 1. Force-Include Comment (`t: "fc"`) — 100% permissionless from any Solana wallet
  if (memo.t === "fc") {
    if (typeof memo.id !== "string" || !HEX_32_RE.test(memo.id)) {
      return { kind: "fc_invalid_id", ok: false };
    }
    const validAr = typeof memo.ar === "string" && VALID_ARWEAVE_TX_RE.test(memo.ar) ? memo.ar : undefined;
    const validCid =
      typeof memo.cid === "string" &&
      !SYNTHETIC_CID_RE.test(memo.cid) &&
      VALID_IPFS_CID_RE.test(memo.cid)
        ? memo.cid
        : undefined;
    if (!validAr && !validCid) {
      return { kind: "fc_invalid_da", ok: false };
    }
    const artifact = await fetcher({
      arweaveTxId: validAr,
      ipfsCid: validCid,
      maxBytes: MAX_COMMENT_BYTES,
    });
    if (!artifact?.data) {
      return {
        kind: "fc_missing_da",
        ok: false,
        transient: isTransientDaFailure(artifact),
      };
    }
    const res = ingestVerifiedComment(state, artifact.data, {
      appId: typeof memo.app === "string" && memo.app.trim() ? memo.app.trim() : "extension",
      commentId: memo.id,
      cid: validCid || "",
      arweaveTxId: validAr || null,
      commitTxSignature: txSig,
      source: "solana_force_include",
      forceIncludeTxSig: txSig,
    });
    if (!deferRescore && res.ok) {
      const db = getStateDb(state);
      recomputeCommentScores(state, db ? new Set([res.id]) : null);
    }
    return { kind: "fc", ...res };
  }

  // 2. Force-Include Vote (`t: "fv"`) — 100% permissionless from any Solana wallet
  if (memo.t === "fv") {
    const vote = {
      protocol: "comment-protocol",
      schema: "vote.v1",
      voter: memo.w,
      comment_id: memo.cid,
      comment_cid_hash: memo.cch,
      value: memo.val,
      created_at: memo.ts,
      nonce: memo.n,
      client: memo.c,
      signature: memo.s,
    };
    const res = ingestVerifiedVote(state, vote, {
      source: "solana_force_include",
      commitTxSignature: txSig,
    });
    if (!deferRescore && res.ok) {
      const db = getStateDb(state);
      recomputeCommentScores(state, db ? new Set([vote.comment_id]) : null);
    }
    return { kind: "fv", ...res };
  }

  // 3. Daily Tally Receipt (`t: "tally"`) — authorized committer only
  if (memo.t === "tally") {
    if (!isAuthorizedCommitter(options)) {
      return { kind: "tally_unauthorized", ok: false };
    }
    if (
      typeof memo.vr !== "string" ||
      !HEX_32_RE.test(memo.vr) ||
      typeof memo.ph !== "string" ||
      memo.ph.length < 8 ||
      !/^[a-f0-9]+$/.test(memo.ph) ||
      typeof memo.e !== "string" ||
      !memo.e
    ) {
      return { kind: "tally_invalid_memo", ok: false };
    }
    const artifact = await fetcher({
      arweaveTxId: memo.ar,
      ipfsCid: memo.m,
      maxBytes: MAX_DA_BYTES,
    });
    const receipt = artifact?.data;
    if (!receipt) {
      return {
        kind: "tally_missing_da",
        ok: false,
        transient: isTransientDaFailure(artifact),
      };
    }
    if (typeof receipt !== "object" || Array.isArray(receipt)) {
      return { kind: "tally_invalid_receipt", ok: false };
    }
    if (
      typeof receipt.topicType !== "string" ||
      !receipt.topicType ||
      typeof receipt.topicKey !== "string" ||
      !receipt.topicKey ||
      receipt.epochDate !== memo.e
    ) {
      return { kind: "tally_invalid_receipt", ok: false };
    }
    const v1PoolHash = sha256Hex(`comment-protocol:pool:v1:${receipt.topicType}:${receipt.topicKey}`);
    const legacyPoolHash = sha256Hex(`${receipt.topicType}:${receipt.topicKey}`);
    const matchedPoolHash =
      v1PoolHash.startsWith(memo.ph) && (receipt.poolHash === undefined || receipt.poolHash === v1PoolHash)
        ? v1PoolHash
        : legacyPoolHash.startsWith(memo.ph) && (receipt.poolHash === undefined || receipt.poolHash === legacyPoolHash)
          ? legacyPoolHash
          : null;
    if (!matchedPoolHash) {
      return { kind: "tally_pool_hash_mismatch", ok: false };
    }
    if (receipt.dailyVoteRoot !== memo.vr) {
      return { kind: "tally_root_mismatch", ok: false };
    }
    const commentBatches = Array.isArray(receipt.commentBatches) ? receipt.commentBatches : [];
    const actionBatches = Array.isArray(receipt.actionBatches) ? receipt.actionBatches : [];
    for (const b of [...commentBatches, ...actionBatches]) {
      if (!b || typeof b !== "object" || typeof b.appId !== "string" || typeof b.merkleRoot !== "string") {
        return { kind: "tally_invalid_receipt", ok: false };
      }
    }
    const rootInputs = [
      ...commentBatches.map((b) => `c:${b.appId}:${b.merkleRoot}`),
      ...actionBatches.map((b) => `a:${b.appId}:${b.merkleRoot}`),
    ].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const computedDailyVoteRoot =
      rootInputs.length > 0
        ? buildMerkleTree(
            rootInputs.map((entry) =>
              Buffer.from(sha256Hex(`daily-root-leaf:${entry}`), "hex"),
            ),
          ).root.toString("hex")
        : sha256Hex(`empty-epoch:${receipt.epochDate}:${receipt.topicType}:${receipt.topicKey}`);
    const expectedBatchRoot =
      typeof receipt.batchDailyRoot === "string" ? receipt.batchDailyRoot : receipt.dailyVoteRoot;
    if (computedDailyVoteRoot !== expectedBatchRoot) {
      return {
        kind: "tally_root_mismatch",
        ok: false,
        expected: expectedBatchRoot,
        computed: computedDailyVoteRoot,
      };
    }

    const entry = {
      txSignature: txSig,
      epochDate: memo.e,
      poolHash: matchedPoolHash,
      poolHashPrefix: memo.ph,
      dailyVoteRoot: memo.vr,
      receiptCid: memo.m || null,
      arweaveTxId: memo.ar || null,
      zkProofCid: memo.zk || null,
      zkProofArweaveTxId: memo.zkar || null,
      topicType: receipt.topicType,
      topicKey: receipt.topicKey,
      top30: Array.isArray(receipt.top30) ? receipt.top30 : [],
    };
    const db = getStateDb(state);
    if (db) {
      db.transaction(() => {
        db.upsertTally(entry);
        db.recordAnchor({
          txSignature: txSig,
          kind: "tally",
          merkleRoot: memo.vr,
          arweaveTxId: memo.ar || null,
          ipfsCid: memo.m || null,
        });
      });
    } else {
      const dupIdx = state.receipts.findIndex((r) => r.txSignature === txSig);
      if (dupIdx >= 0) state.receipts[dupIdx] = entry;
      else state.receipts.push(entry);
    }
    markStatePersistDirty(state);
    return { kind: "tally", ok: true };
  }

  // 4. Signed Action Batch (`t: "actions"`) — authorized committer only
  if (memo.t === "actions") {
    if (!isAuthorizedCommitter(options)) {
      return { kind: "actions_unauthorized", ok: false };
    }
    if (typeof memo.r !== "string" || !HEX_32_RE.test(memo.r)) {
      return { kind: "actions_invalid_root", ok: false };
    }
    const artifact = await fetcher({
      arweaveTxId: memo.ar,
      ipfsCid: memo.m,
      maxBytes: MAX_DA_BYTES,
    });
    const bundle = artifact?.data;
    if (!bundle) {
      return {
        kind: "actions_missing_da",
        ok: false,
        transient: isTransientDaFailure(artifact),
      };
    }
    if (!Array.isArray(bundle.leaves) || bundle.leaves.length === 0) {
      return { kind: "actions_invalid_bundle", ok: false };
    }
    for (const leaf of bundle.leaves) {
      if (!leaf || !leaf.action || typeof leaf.action !== "object") {
        return { kind: "actions_invalid_bundle", ok: false };
      }
    }
    const leafBufs = bundle.leaves.map((leaf) => leafHashForAction(leaf.action));
    const { root } = buildMerkleTree(leafBufs);
    const computedRoot = root.toString("hex");
    if (computedRoot !== memo.r) {
      return {
        kind: "actions_root_mismatch",
        ok: false,
        expected: memo.r,
        computed: computedRoot,
      };
    }

    const db = getStateDb(state);
    const affectedVoteIds = new Set();
    let applied = 0;
    const applyLeaves = () => {
      for (const leaf of bundle.leaves) {
        if (leaf.kind === "vote") {
          const res = ingestVerifiedVote(state, leaf.action, {
            source: "solana_action_batch",
            commitTxSignature: txSig,
            arweaveTxId: memo.ar || null,
          });
          if (res.ok) {
            applied += 1;
            affectedVoteIds.add(leaf.action.comment_id);
          }
        } else if (leaf.kind === "delete") {
          const res = ingestVerifiedDelete(state, leaf.action, {
            source: "solana_action_batch",
            commitTxSignature: txSig,
            arweaveTxId: memo.ar || null,
          });
          if (res.ok) applied += 1;
        } else if (leaf.kind === "moderation") {
          const res = ingestVerifiedModeration(state, leaf.action, {
            source: "solana_action_batch",
            commitTxSignature: txSig,
            arweaveTxId: memo.ar || null,
          });
          if (res.ok) applied += 1;
        }
      }
      if (db) {
        db.recordAnchor({
          txSignature: txSig,
          kind: "actions",
          appId: bundle.appId || memo.app || "extension",
          merkleRoot: computedRoot,
          arweaveTxId: memo.ar || null,
          ipfsCid: memo.m || null,
        });
      }
      if (!deferRescore) {
        recomputeCommentScores(state, db ? affectedVoteIds : null);
      }
    };
    if (db) {
      db.transaction(applyLeaves);
    } else {
      applyLeaves();
    }
    markStatePersistDirty(state);
    return { kind: "actions", ok: true, merkleRoot: computedRoot, applied };
  }

  // 5. Comment Batch Manifest (default comment batch memo with `r` + `m`/`ar`) — authorized committer only
  if (typeof memo.r === "string" && HEX_32_RE.test(memo.r) && (memo.ar || memo.m)) {
    if (!isAuthorizedCommitter(options)) {
      return { kind: "batch_unauthorized", ok: false };
    }
    const artifact = await fetcher({
      arweaveTxId: memo.ar,
      ipfsCid: memo.m,
      maxBytes: MAX_DA_BYTES,
    });
    const manifest = artifact?.data;
    if (!manifest) {
      return {
        kind: "batch_missing_da",
        ok: false,
        transient: isTransientDaFailure(artifact),
      };
    }
    if (!Array.isArray(manifest.leaves) || manifest.leaves.length === 0) {
      return { kind: "batch_invalid_manifest", ok: false };
    }

    const batchAppId = manifest.appId || memo.app || "extension";
    for (const l of manifest.leaves) {
      if (
        !l ||
        typeof l !== "object" ||
        typeof l.commentId !== "string" ||
        typeof l.targetHash !== "string" ||
        typeof l.cidHash !== "string" ||
        typeof l.author !== "string"
      ) {
        return { kind: "batch_invalid_manifest", ok: false };
      }
    }
    // Recompute RFC-6962 Merkle root locally and verify it matches the on-chain Solana Memo!
    const leafBufs = manifest.leaves.map((l) =>
      leafHashForComment({
        id: l.commentId,
        appId: batchAppId,
        targetHash: l.targetHash,
        cidHash: l.cidHash,
        author: l.author,
      }),
    );
    const { root, layers } = buildMerkleTree(leafBufs);
    const computedRoot = root.toString("hex");
    if (computedRoot !== memo.r) {
      return {
        kind: "batch_root_mismatch",
        ok: false,
        expected: memo.r,
        computed: computedRoot,
      };
    }

    const batchRecord = {
      merkleRoot: computedRoot,
      appId: batchAppId,
      onChainBatchId: String(memo.b || ""),
      treeIdHash: manifest.treeIdHash || null,
      manifestCid: memo.m || null,
      arweaveTxId: memo.ar || null,
      commitTxSignature: txSig,
      leafCount: manifest.leaves.length,
    };

    // Fetch all missing leaf payloads asynchronously BEFORE starting a SQLite transaction
    const resolvedLeaves = [];
    let transientMisses = 0;
    for (let i = 0; i < manifest.leaves.length; i++) {
      const leaf = manifest.leaves[i];
      if (!leaf || typeof leaf !== "object") continue;
      if (typeof leaf.cid !== "string" || !leaf.cid || sha256Hex(leaf.cid) !== leaf.cidHash) {
        continue;
      }
      const proof = merkleProofForLeaf(layers, i);
      const leafHex = leafBufs[i].toString("hex");
      if (!verifyMerkleProof(leafHex, i, proof, computedRoot)) continue;

      let commentObj = leaf.comment || null;
      if (!commentObj) {
        const hasRealDa =
          Boolean(leaf.arweaveTxId) ||
          (typeof leaf.cid === "string" && !SYNTHETIC_CID_RE.test(leaf.cid));
        if (!hasRealDa) continue;
        const leafArtifact = await fetcher({
          arweaveTxId: leaf.arweaveTxId,
          ipfsCid: leaf.cid,
          maxBytes: MAX_COMMENT_BYTES,
        });
        commentObj = leafArtifact?.data || null;
        if (!commentObj) {
          if (isTransientDaFailure(leafArtifact)) {
            transientMisses += 1;
          }
          continue;
        }
      }

      // Cross-verify leaf metadata matches the signed comment object
      if (
        commentObj.author !== leaf.author ||
        commentObj.target_hash !== leaf.targetHash
      ) {
        continue;
      }

      resolvedLeaves.push({ i, leaf, proof, leafHex, commentObj });
    }

    const db = getStateDb(state);
    let ingested = 0;
    const affectedCommentIds = new Set();
    const commitBatch = () => {
      if (db) {
        db.upsertBatch(batchRecord);
        db.recordAnchor({
          txSignature: txSig,
          kind: "batch",
          appId: batchAppId,
          merkleRoot: computedRoot,
          arweaveTxId: memo.ar || null,
          ipfsCid: memo.m || null,
        });
      } else {
        state.batches[computedRoot] = batchRecord;
      }

      for (const { i, leaf, proof, leafHex, commentObj } of resolvedLeaves) {
        const res = ingestVerifiedComment(state, commentObj, {
          appId: batchAppId,
          commentId: leaf.commentId,
          cid: leaf.cid,
          cidHash: leaf.cidHash,
          onChainBatchId: String(memo.b || ""),
          manifestCid: memo.m || null,
          treeId: manifest.treeIdHash || null,
          commitTxSignature: txSig,
          leafIndex: i,
          leafHash: leafHex,
          merkleRoot: computedRoot,
          merkleProof: proof,
          arweaveTxId: leaf.arweaveTxId || memo.ar || null,
          source: "solana_batch",
        });
        if (res.ok) {
          ingested += 1;
          affectedCommentIds.add(res.id);
        }
      }

      if (!deferRescore) {
        recomputeCommentScores(state, db ? affectedCommentIds : null);
      }
    };

    if (db) {
      db.transaction(commitBatch);
    } else {
      commitBatch();
    }
    markStatePersistDirty(state);

    return {
      kind: "batch",
      ok: transientMisses === 0,
      merkleRoot: computedRoot,
      ingested,
      ...(transientMisses > 0 ? { transient: true, transientMisses } : {}),
    };
  }

  return { kind: "ignored" };
}

export function buildThreadTree(state, targetHash, appId) {
  const db = getStateDb(state);
  let matching;
  if (db) {
    matching = db.getVisibleCommentsByTarget(targetHash, appId);
    if (matching.length === 0) return [];
  } else {
    const idx = getTargetIndex(state);
    const idSet = idx.get(targetHash);
    if (!idSet || idSet.size === 0) return [];

    matching = [];
    for (const id of idSet) {
      if (!Object.hasOwn(state.comments, id)) continue;
      const c = state.comments[id];
      if (!c || c.deleted || c.hidden) continue;
      if (appId && c.appId !== appId) continue;
      matching.push(c);
    }
    matching.sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
  }

  const byId = new Map();
  for (const c of matching) {
    const { object: _omitObject, _canonicalExtras: _omitExtras, ...publicFields } = c;
    byId.set(c.id, { ...publicFields, replies: [] });
  }
  const roots = [];
  for (const node of byId.values()) {
    if (node.parentId && byId.has(node.parentId)) {
      byId.get(node.parentId).replies.push(node);
    } else {
      roots.push(node);
    }
  }
  return roots;
}

let syncing = false;
let activeSyncPromise = null;
let shuttingDown = false;
let syncTimer = null;
const WAL_TRUNCATE_WRITE_THRESHOLD = 500;
const HELIUS_TX_PAGE_LIMIT = 100;
const HELIUS_GTA_UNSUPPORTED_TTL_MS = 15 * 60 * 1000;
const heliusGtaUnsupportedCache = new Map(); // rpcUrl -> expiresAtMs

function isHeliusGtaMarkedUnsupported(rpcUrl, now = Date.now()) {
  const expiresAt = heliusGtaUnsupportedCache.get(rpcUrl);
  if (expiresAt === undefined) return false;
  if (now >= expiresAt) {
    heliusGtaUnsupportedCache.delete(rpcUrl);
    return false;
  }
  return true;
}

function markHeliusGtaUnsupported(rpcUrl, now = Date.now()) {
  heliusGtaUnsupportedCache.set(rpcUrl, now + HELIUS_GTA_UNSUPPORTED_TTL_MS);
}

export function isUnsupportedRpcMethodError(err) {
  if (!err) return false;
  if (typeof err === "object" && "rpcCode" in err && err.rpcCode === -32601) {
    return true;
  }
  const msg = String(err instanceof Error ? err.message : err).toLowerCase();
  return msg.includes("method not found") || msg.includes("unknown method");
}

async function fetchSignaturesBackToCursor(
  addr,
  cursor,
  rpcFn = solanaRpc,
  maxPages = MAX_SIG_PAGES,
) {
  const allSigs = [];
  let before;
  let reachedUntil = false;
  for (let page = 0; page < maxPages; page++) {
    const opts = { limit: SIG_PAGE_LIMIT };
    if (cursor) opts.until = cursor;
    if (before) opts.before = before;
    const sigs = await rpcFn("getSignaturesForAddress", [addr, opts]);
    if (!Array.isArray(sigs) || sigs.length === 0) {
      reachedUntil = true;
      break;
    }
    allSigs.push(...sigs);
    if (sigs.length < SIG_PAGE_LIMIT) {
      reachedUntil = true;
      break;
    }
    before = sigs[sigs.length - 1].signature;
  }
  return { sigs: allSigs, reachedUntil };
}

async function fetchFullTransactionsViaHelius(
  addr,
  { minSlot, startPaginationToken, maxPages = MAX_SIG_PAGES, rpcFn = solanaRpc } = {},
) {
  const allTxs = [];
  const seenTokens = new Set();
  let paginationToken =
    typeof startPaginationToken === "string" && startPaginationToken.trim().length > 0
      ? startPaginationToken.trim()
      : undefined;
  if (paginationToken) {
    seenTokens.add(paginationToken);
  }
  let nextPaginationToken = null;

  for (let page = 0; page < maxPages; page++) {
    const paramsObj = {
      sortOrder: "asc",
      transactionDetails: "full",
      encoding: "jsonParsed",
      commitment: "confirmed",
      maxSupportedTransactionVersion: 0,
      limit: HELIUS_TX_PAGE_LIMIT,
    };
    if (typeof minSlot === "number" && Number.isFinite(minSlot) && minSlot >= 0) {
      paramsObj.filters = { slot: { gte: minSlot } };
    }
    if (paginationToken) {
      paramsObj.paginationToken = paginationToken;
    }

    const res = await rpcFn("getTransactionsForAddress", [addr, paramsObj]);
    const items = Array.isArray(res)
      ? res
      : res && typeof res === "object" && Array.isArray(res.data)
        ? res.data
        : null;
    if (!items) {
      throw new Error("Invalid getTransactionsForAddress response");
    }

    allTxs.push(...items);

    const nextToken =
      !Array.isArray(res) &&
      typeof res?.paginationToken === "string" &&
      res.paginationToken.trim().length > 0
        ? res.paginationToken.trim()
        : null;

    if (!nextToken || seenTokens.has(nextToken)) {
      nextPaginationToken = null;
      break;
    }
    seenTokens.add(nextToken);
    paginationToken = nextToken;
    nextPaginationToken = nextToken;
  }

  return { txs: allTxs, nextPaginationToken };
}

function hasSeenTx(state, sig) {
  const db = getStateDb(state);
  if (db) return db.hasSeenTx(sig);
  return Boolean(state.seenTxs && Object.hasOwn(state.seenTxs, sig));
}

function markTxSeen(state, sig, slot) {
  const db = getStateDb(state);
  const normalizedSlot = typeof slot === "number" && Number.isFinite(slot) ? slot : null;
  if (db) {
    db.transaction(() => {
      db.upsertSeenTx(sig, normalizedSlot, Date.now());
      db.deleteRetryCount(sig);
    });
  } else {
    state.seenTxs[sig] = {
      slot: normalizedSlot,
      ts: Date.now(),
    };
    if (state.retryCounts && Object.hasOwn(state.retryCounts, sig)) {
      delete state.retryCounts[sig];
    }
  }
  markStatePersistDirty(state);
}

function recordTransientTxFailure(state, sig, slot, maxRetries = MAX_TX_RETRIES) {
  const db = getStateDb(state);
  if (db) {
    const prevRetries = db.getRetryCount(sig);
    const nextRetries = prevRetries + 1;
    if (nextRetries >= maxRetries) {
      markTxSeen(state, sig, slot);
      console.warn(`[indexer] Dead-lettering tx ${sig} after ${nextRetries} transient failures`);
      return { transientFailure: false, deadLettered: true };
    }
    db.setRetryCount(sig, nextRetries, MAX_RETRY_ENTRIES);
    markStatePersistDirty(state);
    return { transientFailure: true, deadLettered: false };
  }
  if (!state.retryCounts || typeof state.retryCounts !== "object") {
    state.retryCounts = {};
  }
  const prevRetries = Object.hasOwn(state.retryCounts, sig)
    ? Number(state.retryCounts[sig]) || 0
    : 0;
  const nextRetries = prevRetries + 1;
  if (nextRetries >= maxRetries) {
    markTxSeen(state, sig, slot);
    console.warn(`[indexer] Dead-lettering tx ${sig} after ${nextRetries} transient failures`);
    return { transientFailure: false, deadLettered: true };
  }
  if (!Object.hasOwn(state.retryCounts, sig)) {
    const retryKeys = Object.keys(state.retryCounts);
    if (retryKeys.length >= MAX_RETRY_ENTRIES) {
      delete state.retryCounts[retryKeys[0]];
    }
  }
  state.retryCounts[sig] = nextRetries;
  markStatePersistDirty(state);
  return { transientFailure: true, deadLettered: false };
}

async function ingestRpcTransaction(
  state,
  tx,
  sig,
  fetcher,
  { slot, maxRetries = MAX_TX_RETRIES } = {},
) {
  const txSlot = typeof tx?.slot === "number" ? tx.slot : slot;
  if (tx?.meta?.err) {
    markTxSeen(state, sig, txSlot);
    return { dirty: false, transientFailure: false, deadLettered: false };
  }
  const signers = extractSignersFromRpcTx(tx);
  const memos = extractMemosFromRpcTx(tx);
  let txHadTransientFailure = false;
  let dirty = false;

  for (const m of memos) {
    const res = await processProtocolMemo(
      state,
      m,
      sig,
      fetcher,
      { signers, deferRescore: true },
    );
    if (res?.transient) {
      txHadTransientFailure = true;
    }
    if (res?.ok) {
      dirty = true;
    }
  }

  if (!txHadTransientFailure) {
    markTxSeen(state, sig, txSlot);
    return { dirty, transientFailure: false, deadLettered: false };
  }
  const retryOutcome = recordTransientTxFailure(state, sig, txSlot, maxRetries);
  return { dirty, ...retryOutcome };
}

/**
 * Syncs a single watched Solana address into `state`.
 * Prefers Helius `getTransactionsForAddress` (`sortOrder: "asc"`, `transactionDetails: "full"`)
 * to eliminate N+1 `getTransaction` round-trips, and falls back to `getSignaturesForAddress` +
 * `getTransaction` ONLY when the RPC explicitly reports method-not-found (`-32601`).
 */
export async function syncAddress(state, addr, opts = {}) {
  const rpcFn = opts.rpcFn ?? solanaRpc;
  const fetcher = opts.fetcher ?? fetchProtocolArtifact;
  const useCustomRpcFn = Boolean(opts.rpcFn);
  const maxPages =
    typeof opts.maxPages === "number" && Number.isInteger(opts.maxPages) && opts.maxPages > 0
      ? opts.maxPages
      : MAX_SIG_PAGES;
  const maxRetries =
    typeof opts.maxTxRetries === "number" &&
    Number.isInteger(opts.maxTxRetries) &&
    opts.maxTxRetries > 0
      ? opts.maxTxRetries
      : MAX_TX_RETRIES;
  const currentRpcUrl = getSolanaRpcUrl();
  const allowHeliusGta =
    opts.allowHeliusGta ??
    (process.env.HELIUS_BACKFILL_ENABLED !== "false" &&
      (useCustomRpcFn || !isHeliusGtaMarkedUnsupported(currentRpcUrl)));

  if (!state.lastSlots || typeof state.lastSlots !== "object") {
    state.lastSlots = {};
  }
  if (!state.paginationTokens || typeof state.paginationTokens !== "object") {
    state.paginationTokens = {};
  }
  if (!state.retryCounts || typeof state.retryCounts !== "object") {
    state.retryCounts = {};
  }

  const cursor = Object.hasOwn(state.cursors, addr) ? state.cursors[addr] : undefined;
  let lastSlot = Object.hasOwn(state.lastSlots, addr) ? state.lastSlots[addr] : undefined;
  const prevCursor = cursor;
  const prevLastSlot = lastSlot;
  const prevPaginationJson = Object.hasOwn(state.paginationTokens, addr)
    ? JSON.stringify(state.paginationTokens[addr])
    : null;

  // L-V4-03: Seed legacy `lastSlots[addr]` once via `getSignatureStatuses([cursor])` when
  // upgrading an older state file that tracks `cursors[addr]` without `lastSlots[addr]`.
  if (allowHeliusGta && cursor && lastSlot === undefined) {
    try {
      const statusRes = await rpcFn("getSignatureStatuses", [
        [cursor],
        { searchTransactionHistory: true },
      ]);
      const statusEntry = Array.isArray(statusRes?.value) ? statusRes.value[0] : null;
      if (statusEntry && typeof statusEntry.slot === "number" && Number.isFinite(statusEntry.slot)) {
        lastSlot = statusEntry.slot;
        state.lastSlots[addr] = lastSlot;
      }
    } catch {
      // Best-effort legacy slot seed; fall through to standard_rpc catch-up below.
    }
  }

  let dirty = false;
  let txStateChanged = false;
  let contiguousSucceededSig = null;
  let contiguousSucceededSlot = undefined;
  let hitTransientFailure = false;
  let usedHeliusGta = false;
  let standardReachedUntil = false;

  try {
    const canTryHeliusGta = allowHeliusGta && (lastSlot !== undefined || !cursor);
    const savedPagination = Object.hasOwn(state.paginationTokens, addr)
      ? state.paginationTokens[addr]
      : null;
    const resumeToken =
      savedPagination && typeof savedPagination.paginationToken === "string"
        ? savedPagination.paginationToken
        : undefined;
    const resumeMinSlot =
      savedPagination && Object.hasOwn(savedPagination, "filterSlot")
        ? savedPagination.filterSlot ?? undefined
        : savedPagination && typeof savedPagination.slot === "number"
          ? savedPagination.slot
          : lastSlot;

    let gtaResult = null;
    if (canTryHeliusGta) {
      try {
        gtaResult = await fetchFullTransactionsViaHelius(addr, {
          minSlot: resumeMinSlot,
          startPaginationToken: resumeToken,
          maxPages,
          rpcFn,
        });
        usedHeliusGta = true;
      } catch (err) {
        if (isUnsupportedRpcMethodError(err)) {
          if (!useCustomRpcFn) {
            markHeliusGtaUnsupported(currentRpcUrl);
          }
          // Fall back cleanly to standard getSignaturesForAddress + getTransaction below.
        } else {
          if (resumeToken) {
            const msg = String(err instanceof Error ? err.message : err).toLowerCase();
            if ((typeof err === "object" && err && err.rpcCode === -32602) || msg.includes("pagination")) {
              delete state.paginationTokens[addr];
            }
          }
          // Rethrow transient Helius errors (429/5xx/timeout/network) so the next cycle
          // retries from `lastSlot` without skipping backlog via descending `standard_rpc`.
          throw err;
        }
      }
    }

    if (usedHeliusGta && gtaResult) {
      // Ingestion runs OUTSIDE the Helius fetch try/catch so ingestion errors are never
      // misclassified as unsupported RPC methods or silently swallowed.
      for (const tx of gtaResult.txs) {
        if (shuttingDown) break;
        const sig =
          typeof tx?.transaction?.signatures?.[0] === "string"
            ? tx.transaction.signatures[0]
            : typeof tx?.signature === "string"
              ? tx.signature
              : null;
        if (!sig) continue;
        const slot = typeof tx?.slot === "number" ? tx.slot : undefined;

        if (hasSeenTx(state, sig)) {
          if (!hitTransientFailure) {
            contiguousSucceededSig = sig;
            if (slot !== undefined) contiguousSucceededSlot = slot;
          }
          continue;
        }

        const result = await ingestRpcTransaction(state, tx, sig, fetcher, {
          slot,
          maxRetries,
        });
        txStateChanged = true;
        if (result.dirty) dirty = true;
        if (result.transientFailure) {
          hitTransientFailure = true;
        } else if (!hitTransientFailure) {
          contiguousSucceededSig = sig;
          if (slot !== undefined) contiguousSucceededSlot = slot;
        }
      }

      if (!hitTransientFailure && !shuttingDown) {
        if (gtaResult.nextPaginationToken) {
          state.paginationTokens[addr] = {
            slot: contiguousSucceededSlot ?? resumeMinSlot ?? null,
            filterSlot: resumeMinSlot ?? null,
            paginationToken: gtaResult.nextPaginationToken,
          };
        } else if (Object.hasOwn(state.paginationTokens, addr)) {
          delete state.paginationTokens[addr];
        }
      }
    }

    if (!usedHeliusGta) {
      const { sigs, reachedUntil } = await fetchSignaturesBackToCursor(
        addr,
        cursor,
        rpcFn,
        maxPages,
      );
      standardReachedUntil = reachedUntil;
      if (cursor && !reachedUntil) {
        console.warn(
          `[indexer] standard_rpc reached MAX_SIG_PAGES (${maxPages}) before until=${cursor} for ${addr}; holding cursor to avoid skipping gap`,
        );
      }

      for (const info of [...sigs].reverse()) {
        if (shuttingDown) break;
        const slot = typeof info.slot === "number" ? info.slot : undefined;
        if (info.err) {
          if (!hitTransientFailure) {
            contiguousSucceededSig = info.signature;
            if (slot !== undefined) contiguousSucceededSlot = slot;
          }
          continue;
        }
        if (hasSeenTx(state, info.signature)) {
          if (!hitTransientFailure) {
            contiguousSucceededSig = info.signature;
            if (slot !== undefined) contiguousSucceededSlot = slot;
          }
          continue;
        }
        const tx = await rpcFn("getTransaction", [
          info.signature,
          { encoding: "jsonParsed", commitment: "confirmed", maxSupportedTransactionVersion: 0 },
        ]);
        if (!tx) {
          const retryOutcome = recordTransientTxFailure(
            state,
            info.signature,
            slot,
            maxRetries,
          );
          txStateChanged = true;
          if (retryOutcome.transientFailure) {
            hitTransientFailure = true;
          } else if (!hitTransientFailure) {
            contiguousSucceededSig = info.signature;
            if (slot !== undefined) contiguousSucceededSlot = slot;
          }
          continue;
        }
        const txSlot = typeof tx.slot === "number" ? tx.slot : slot;
        const result = await ingestRpcTransaction(state, tx, info.signature, fetcher, {
          slot: txSlot,
          maxRetries,
        });
        txStateChanged = true;
        if (result.dirty) dirty = true;
        if (result.transientFailure) {
          hitTransientFailure = true;
        } else if (!hitTransientFailure) {
          contiguousSucceededSig = info.signature;
          if (txSlot !== undefined) contiguousSucceededSlot = txSlot;
        }
      }
    }
  } finally {
    const canAdvanceCursor = usedHeliusGta || standardReachedUntil || !cursor;
    if (canAdvanceCursor) {
      if (contiguousSucceededSig) {
        state.cursors[addr] = contiguousSucceededSig;
      }
      if (contiguousSucceededSlot !== undefined) {
        state.lastSlots[addr] = contiguousSucceededSlot;
      }
    }
    const nextCursor = Object.hasOwn(state.cursors, addr) ? state.cursors[addr] : undefined;
    const nextLastSlot = Object.hasOwn(state.lastSlots, addr) ? state.lastSlots[addr] : undefined;
    const nextPaginationJson = Object.hasOwn(state.paginationTokens, addr)
      ? JSON.stringify(state.paginationTokens[addr])
      : null;
    const metaChanged =
      nextCursor !== prevCursor ||
      nextLastSlot !== prevLastSlot ||
      nextPaginationJson !== prevPaginationJson;
    if (metaChanged) {
      markStatePersistDirty(state);
    }
    if (txStateChanged || nextLastSlot !== prevLastSlot) {
      pruneSeenTxs(state);
    }
    // H-23: Always flush any queued dirty comment score recomputations even when
    // syncAddress throws mid-batch after committing earlier votes/comments.
    try {
      flushDirtyCommentScores(state);
    } catch (err) {
      console.warn("[indexer] Failed to flush dirty comment scores in syncAddress:", redactRpcError(err));
    }
  }

  return { dirty, mode: usedHeliusGta ? "helius_gta" : "standard_rpc" };
}

export async function syncOnce(state, opts = {}) {
  if (syncing || shuttingDown) return { synced: false, dirty: false, saved: false };
  syncing = true;
  const runPromise = (async () => {
    let dirty = false;
    let saved = false;
    const watchAddresses = opts.watchAddresses ?? WATCH_ADDRESSES;
    const saveFn = opts.saveFn ?? saveState;
    const db = getStateDb(state);
    const writesAtStart = db ? db.writeOps : 0;
    const checkpointThreshold =
      typeof opts.checkpointWriteThreshold === "number" && opts.checkpointWriteThreshold > 0
        ? opts.checkpointWriteThreshold
        : WAL_TRUNCATE_WRITE_THRESHOLD;
    try {
      const beforePersistDirty = Boolean(STATE_PERSIST_DIRTY.get(state));
      for (const addr of watchAddresses) {
        if (shuttingDown) break;
        try {
          const res = await syncAddress(state, addr, opts);
          if (res.dirty) dirty = true;
        } catch (err) {
          console.warn(`[indexer] sync warning for ${addr}:`, redactRpcError(err));
        }
      }
      const dirtyIds = STATE_DIRTY_COMMENT_IDS.get(state);
      const hasPendingDirtyIds = Boolean(db && dirtyIds && dirtyIds.size > 0);
      if (dirty || hasPendingDirtyIds) {
        if (db && dirtyIds && dirtyIds.size > 0) {
          recomputeCommentScores(state, new Set(dirtyIds));
        } else if (dirty) {
          recomputeCommentScores(state);
        }
      }
      const shouldPersist =
        dirty || hasPendingDirtyIds || beforePersistDirty || Boolean(STATE_PERSIST_DIRTY.get(state));
      // Refresh in-memory liveness timestamp for /health, but NEVER rewrite disk/SQLite on idle ticks
      state.lastSyncAt = new Date().toISOString();
      if (shouldPersist) {
        await saveFn(state, { force: true });
        STATE_PERSIST_DIRTY.set(state, false);
        saved = true;
      }
      if (db && db.writeOps - writesAtStart >= checkpointThreshold) {
        db.checkpoint("TRUNCATE");
      }
      return { synced: true, dirty, saved };
    } catch (err) {
      console.warn("[indexer] sync cycle error:", redactRpcError(err));
      return { synced: false, dirty, saved };
    } finally {
      syncing = false;
    }
  })();
  activeSyncPromise = runPromise;
  try {
    return await runPromise;
  } finally {
    if (activeSyncPromise === runPromise) {
      activeSyncPromise = null;
    }
  }
}

function sendJson(res, status, data, extraHeaders = {}, isHead = false) {
  const payload = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  if (isHead) {
    res.end();
  } else {
    res.end(payload);
  }
}

export function handleRequest(state, req, res) {
  const method = (req.method || "GET").toUpperCase();
  if (method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
    });
    res.end();
    return;
  }

  if (method !== "GET" && method !== "HEAD") {
    return sendJson(
      res,
      405,
      { error: "Method not allowed" },
      { Allow: "GET, HEAD, OPTIONS" },
      false,
    );
  }
  const isHead = method === "HEAD";

  let url;
  try {
    url = new URL(req.url || "/", "http://indexer.local");
  } catch {
    return sendJson(res, 400, { error: "Invalid request URL" }, {}, isHead);
  }
  const pathname = url.pathname;
  const db = getStateDb(state);

  if (pathname === "/health" || pathname === "/api/v1/stats") {
    const counts = db
      ? db.getCounts()
      : {
          comments: Object.keys(state.comments).length,
          votes: Object.keys(state.votes).length,
          batches: Object.keys(state.batches).length,
          receipts: state.receipts.length,
        };
    return sendJson(
      res,
      200,
      {
        ok: true,
        service: "comment-protocol-community-indexer",
        storage: db ? "sqlite-wal" : "memory",
        solanaRpc: redactRpcUrl(getSolanaRpcUrl()),
        arweaveGateway: redactRpcUrl(getArweaveGatewayUrl()),
        watchAddresses: WATCH_ADDRESSES,
        committerAddresses: COMMITTER_ADDRESSES,
        lastSyncAt: state.lastSyncAt,
        counts,
      },
      {},
      isHead,
    );
  }

  const threadMatch = pathname.match(/^\/api\/v1\/thread\/([a-f0-9]{64})$/);
  if (threadMatch) {
    const targetHash = threadMatch[1];
    const appId = url.searchParams.get("appId") || undefined;
    const comments = buildThreadTree(state, targetHash, appId);
    return sendJson(
      res,
      200,
      {
        indexer: "community-indexer",
        comments,
        viewerVotedIds: [],
      },
      {},
      isHead,
    );
  }

  const commentMatch = pathname.match(/^\/api\/v1\/comment\/([a-zA-Z0-9_-]{1,128})$/);
  if (commentMatch) {
    const id = commentMatch[1];
    const c = db
      ? db.getComment(id)
      : Object.hasOwn(state.comments, id)
        ? state.comments[id]
        : null;
    if (!c || c.deleted || c.hidden) {
      return sendJson(res, 404, { error: "Comment not found" }, {}, isHead);
    }
    const { object: _omitObject, _canonicalExtras: _omitExtras, ...publicFields } = c;
    return sendJson(res, 200, publicFields, {}, isHead);
  }

  const proofMatch = pathname.match(/^\/api\/v1\/comment\/([a-zA-Z0-9_-]{1,128})\/proof$/);
  if (proofMatch) {
    const id = proofMatch[1];
    const c = db
      ? db.getComment(id)
      : Object.hasOwn(state.comments, id)
        ? state.comments[id]
        : null;
    if (!c || c.deleted || c.hidden) {
      return sendJson(res, 404, { error: "Comment not found" }, {}, isHead);
    }
    const batch = c.merkleRoot
      ? db
        ? db.getBatch(c.merkleRoot)
        : Object.hasOwn(state.batches, c.merkleRoot)
          ? state.batches[c.merkleRoot]
          : null
      : null;
    const verifiedOnChain = Boolean(c.verifiedOnChain && c.commitTxSignature);
    const arweaveTxId = c.arweaveTxId ?? batch?.arweaveTxId ?? null;
    return sendJson(
      res,
      200,
      {
        commentId: c.id,
        contentAddressed: c.contentAddressed,
        cid: c.cid,
        cidHash: c.cidHash,
        verified: verifiedOnChain,
        verifiedOnChain,
        origin: verifiedOnChain ? "direct" : "indexed",
        source: c.source,
        forceIncludeTxSig: c.forceIncludeTxSig ?? null,
        batchId: c.onChainBatchId ?? null,
        treeId: c.treeId ?? batch?.treeIdHash ?? null,
        leafIndex: c.leafIndex ?? null,
        leafHash: c.leafHash ?? null,
        merkleRoot: c.merkleRoot ?? null,
        merkleProof: c.merkleProof || [],
        solanaTx: c.commitTxSignature ?? null,
        solanaRecord: c.commitTxSignature ? SOLANA_MEMO_PROGRAM_ID : null,
        manifestCid: c.manifestCid ?? batch?.manifestCid ?? null,
        arweaveTxId,
        arweaveUrl: arweaveTxId ? `${redactRpcUrl(getArweaveGatewayUrl())}/${arweaveTxId}` : null,
        commitmentStatus: c.commitmentStatus,
        signature: c.signature,
        nonce: c.nonce,
        client: c.client,
        object: c.object ?? reconstructCanonicalComment(c),
      },
      {},
      isHead,
    );
  }

  const receiptsMatch = pathname.match(/^\/api\/v1\/pools\/([^/]+)\/([^/]+)\/receipts$/);
  if (receiptsMatch) {
    let topicType;
    let topicKey;
    try {
      topicType = decodeURIComponent(receiptsMatch[1]);
      topicKey = decodeURIComponent(receiptsMatch[2]);
    } catch {
      return sendJson(res, 400, { error: "Invalid URL encoding" }, {}, isHead);
    }
    const matching = db
      ? db.getTalliesByTopic(topicType, topicKey)
      : state.receipts.filter(
          (r) => r.topicType === topicType && r.topicKey === topicKey,
        );
    return sendJson(res, 200, { topicType, topicKey, receipts: matching }, {}, isHead);
  }

  return sendJson(res, 404, { error: "Not found" }, {}, isHead);
}

function startServer(state) {
  const server = http.createServer((req, res) => {
    handleRequest(state, req, res);
  });

  server.listen(PORT, () => {
    console.log(
      `[indexer] Comment Protocol Community Indexer listening on http://0.0.0.0:${PORT}`,
    );
  });
  return server;
}

async function runSelfTest() {
  const assert = (cond, msg) => {
    if (!cond) throw new Error(msg);
  };

  // 0. Base58 all-zero / all-"1" edge cases
  assert(base58Encode(Buffer.from([0])) === "1", "base58Encode([0]) should be '1'");
  assert(base58Decode("1").equals(Buffer.from([0])), "base58Decode('1') should be [0]");
  const sysProg = "1".repeat(32);
  const sysBytes = base58Decode(sysProg);
  assert(
    sysBytes.length === 32 && sysBytes.equals(Buffer.alloc(32, 0)),
    "base58Decode(32x '1') should be 32 zero bytes",
  );
  assert(
    base58Encode(Buffer.alloc(32, 0)) === sysProg,
    "base58Encode(32 zero bytes) should be 32x '1'",
  );

  const state = createEmptyState();
  const makeWallet = () => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const spki = publicKey.export({ format: "der", type: "spki" });
    const rawPub = spki.subarray(spki.length - 32);
    return { pubkey: base58Encode(rawPub), privateKey };
  };

  const signComment = (wallet, fields) => {
    const unsigned = {
      protocol: "comment-protocol",
      schema: "comment.v1",
      author: wallet.pubkey,
      target: fields.target,
      target_hash: fields.target_hash,
      parent: fields.parent ?? null,
      body: fields.body,
      body_format: "plain_text",
      created_at: fields.created_at,
      nonce: fields.nonce,
      client: fields.client || "community-indexer-test",
    };
    const msg = [
      "COMMENT_PROTOCOL_COMMENT_V1",
      unsigned.schema,
      unsigned.author,
      unsigned.target_hash,
      unsigned.parent ?? "",
      sha256Hex(unsigned.body),
      unsigned.created_at,
      unsigned.nonce,
      unsigned.client,
    ].join("\n");
    const signature = base58Encode(ed25519Sign(null, Buffer.from(msg, "utf8"), wallet.privateKey));
    return { ...unsigned, signature };
  };

  const signVote = (wallet, fields) => {
    const unsigned = {
      protocol: "comment-protocol",
      schema: "vote.v1",
      voter: wallet.pubkey,
      comment_id: fields.comment_id,
      comment_cid_hash: fields.comment_cid_hash,
      value: fields.value,
      created_at: fields.created_at,
      nonce: fields.nonce,
      client: fields.client || "extension",
    };
    const msg = [
      "COMMENT_PROTOCOL_VOTE_V1",
      unsigned.schema,
      unsigned.voter,
      unsigned.comment_id,
      unsigned.comment_cid_hash,
      String(unsigned.value),
      unsigned.created_at,
      unsigned.nonce,
      unsigned.client,
    ].join("\n");
    const signature = base58Encode(ed25519Sign(null, Buffer.from(msg, "utf8"), wallet.privateKey));
    return { ...unsigned, signature };
  };

  const signDelete = (wallet, fields) => {
    const unsigned = {
      protocol: "comment-protocol",
      schema: "delete.v1",
      author: wallet.pubkey,
      comment_id: fields.comment_id,
      comment_cid_hash: fields.comment_cid_hash,
      created_at: fields.created_at,
      nonce: fields.nonce,
      client: fields.client || "extension",
    };
    const msg = [
      "COMMENT_PROTOCOL_DELETE_V1",
      unsigned.schema,
      unsigned.author,
      unsigned.comment_id,
      unsigned.comment_cid_hash,
      unsigned.created_at,
      unsigned.nonce,
      unsigned.client,
    ].join("\n");
    const signature = base58Encode(ed25519Sign(null, Buffer.from(msg, "utf8"), wallet.privateKey));
    return { ...unsigned, signature };
  };

  const signModeration = (wallet, fields) => {
    const unsigned = {
      protocol: "comment-protocol",
      schema: "moderation.v1",
      moderator: wallet.pubkey,
      comment_id: fields.comment_id,
      action: fields.action,
      note_hash: sha256Hex(fields.note || ""),
      created_at: fields.created_at,
      nonce: fields.nonce,
      client: fields.client || "moderator",
    };
    const msg = [
      "COMMENT_PROTOCOL_MODERATION_V1",
      unsigned.schema,
      unsigned.moderator,
      unsigned.comment_id,
      unsigned.action,
      unsigned.note_hash,
      unsigned.created_at,
      unsigned.nonce,
      unsigned.client,
    ].join("\n");
    const signature = base58Encode(ed25519Sign(null, Buffer.from(msg, "utf8"), wallet.privateKey));
    return { ...unsigned, signature };
  };

  const committer = makeWallet();
  const attacker = makeWallet();
  const author = makeWallet();
  const voter1 = makeWallet();
  const voter2 = makeWallet();
  const moderator = makeWallet();

  const targetId = "https://example.com/article";
  const targetHash = sha256Hex(`url:${targetId}`);

  // 1. Validate crypto hardening (control chars, body > 4000, target_hash mismatch)
  const badControl = signComment(author, {
    target: { type: "url", id: targetId },
    target_hash: targetHash,
    body: "hi",
    created_at: "2026-12-21T15:00:00.000Z",
    nonce: "bad\nnonce",
  });
  assert(!verifyCanonicalComment(badControl), "Control char in nonce must fail verification");

  const tooLong = signComment(author, {
    target: { type: "url", id: targetId },
    target_hash: targetHash,
    body: "x".repeat(MAX_BODY_LENGTH + 1),
    created_at: "2026-12-21T15:00:00.000Z",
    nonce: "long-nonce",
  });
  assert(!verifyCanonicalComment(tooLong), "Body > 4000 chars must fail verification");

  const badTargetHash = signComment(author, {
    target: { type: "url", id: "https://other.com/page" },
    target_hash: targetHash,
    body: "spoofed target",
    created_at: "2026-12-21T15:00:00.000Z",
    nonce: "bad-th",
  });
  assert(!verifyCanonicalComment(badTargetHash), "Mismatched target_hash must fail verification");

  // 2. Real batch manifest (NO inline leaf.comment — fetches comment via IPFS/Arweave like committer.ts)
  const signedComment1 = signComment(author, {
    target: { type: "url", id: targetId },
    target_hash: targetHash,
    body: "Decentralized comment verified purely from Solana + Arweave!",
    created_at: "2026-12-21T15:00:00.000Z",
    nonce: "selftest-nonce-1",
  });
  const commentId1 = computeContentAddressedCommentId(signedComment1);
  const cid1 = "bafkreiselftestcommentcid1234567890abcdef";
  const cidHash1 = sha256Hex(cid1);

  const signedComment2 = signComment(author, {
    target: { type: "url", id: targetId },
    target_hash: targetHash,
    body: "Second comment that will be deleted by author via actions batch.",
    created_at: "2026-12-21T15:01:00.000Z",
    nonce: "selftest-nonce-2",
  });
  const commentId2 = computeContentAddressedCommentId(signedComment2);
  const cid2 = "bafkreiselftestcommentcid2234567890abcdef";
  const cidHash2 = sha256Hex(cid2);

  const leafBuf1 = leafHashForComment({
    id: commentId1,
    appId: "extension",
    targetHash,
    cidHash: cidHash1,
    author: author.pubkey,
  });
  const leafBuf2 = leafHashForComment({
    id: commentId2,
    appId: "extension",
    targetHash,
    cidHash: cidHash2,
    author: author.pubkey,
  });
  const { root: batchRoot } = buildMerkleTree([leafBuf1, leafBuf2]);
  const merkleRoot = batchRoot.toString("hex");
  const arBatchTx = "A".repeat(43);
  const manifestCid = "bafkreiselftestmanifestcid1234567890abcd";
  const arFcTx = "B".repeat(43);
  const arActionsTx = "C".repeat(43);
  const arTallyTx = "D".repeat(43);

  const signedFcComment = signComment(voter1, {
    target: { type: "url", id: targetId },
    target_hash: targetHash,
    body: "Permissionless Force-Include comment from any wallet!",
    created_at: "2026-12-21T15:02:00.000Z",
    nonce: "fc-nonce-1",
  });
  const fcCommentId = computeContentAddressedCommentId(signedFcComment);
  const fcCid = "bafkreiselftestforcecid1234567890abcdefg";

  const mockArtifacts = {
    [arBatchTx]: {
      version: 1,
      schema: "comment-protocol-batch-manifest.v1",
      appId: "extension",
      merkleRoot,
      treeIdHash: sha256Hex("batch:extension:1"),
      leaves: [
        {
          leafIndex: 0,
          commentId: commentId1,
          cid: cid1,
          cidHash: cidHash1,
          targetHash,
          author: author.pubkey,
        },
        {
          leafIndex: 1,
          commentId: commentId2,
          cid: cid2,
          cidHash: cidHash2,
          targetHash,
          author: author.pubkey,
        },
      ],
    },
    [cid1]: signedComment1,
    [cid2]: signedComment2,
    [arFcTx]: signedFcComment,
  };

  const mockFetch = async ({ arweaveTxId, ipfsCid }) => {
    if (arweaveTxId && Object.hasOwn(mockArtifacts, arweaveTxId)) {
      return { data: mockArtifacts[arweaveTxId], daSource: "arweave" };
    }
    if (ipfsCid && Object.hasOwn(mockArtifacts, ipfsCid)) {
      return { data: mockArtifacts[ipfsCid], daSource: "ipfs" };
    }
    return null;
  };

  const batchMemo = JSON.stringify({
    p: "comment-protocol",
    v: 1,
    app: "extension",
    b: "1",
    n: 2,
    r: merkleRoot,
    m: manifestCid,
    ar: arBatchTx,
  });

  // Spoofed batch from non-committer MUST be rejected
  const spoofBatchRes = await processProtocolMemo(
    state,
    batchMemo,
    "SpoofBatchTxSig",
    mockFetch,
    { signers: [attacker.pubkey], committerAddresses: [committer.pubkey] },
  );
  assert(
    spoofBatchRes.kind === "batch_unauthorized",
    `Unauthorized batch should be rejected: ${JSON.stringify(spoofBatchRes)}`,
  );

  // Legitimate batch from authorized committer MUST succeed
  const batchRes = await processProtocolMemo(
    state,
    batchMemo,
    "SimBatchTxSig1111",
    mockFetch,
    { signers: [committer.pubkey], committerAddresses: [committer.pubkey] },
  );
  assert(
    batchRes.kind === "batch" && batchRes.ok && batchRes.ingested === 2,
    `Batch ingest failed: ${JSON.stringify(batchRes)}`,
  );

  // 3. Permissionless Force-Include Comment (`t: "fc"`) & hijack/legacy CUID rejection
  const badLegacyFcMemo = JSON.stringify({
    p: "comment-protocol",
    v: 1,
    t: "fc",
    app: "extension",
    id: "clxyz123456legacycuid",
    ar: arFcTx,
  });
  const badFcRes = await processProtocolMemo(
    state,
    badLegacyFcMemo,
    "BadFcTx",
    mockFetch,
    { signers: [attacker.pubkey], committerAddresses: [committer.pubkey] },
  );
  assert(badFcRes.kind === "fc_invalid_id", "Non-hex fc id must be rejected");

  // Attempt to hijack already-committed comment1 with evil appId via fc
  mockArtifacts["E".repeat(43)] = signedComment1;
  const hijackFcMemo = JSON.stringify({
    p: "comment-protocol",
    v: 1,
    t: "fc",
    app: "evil-app",
    id: commentId1,
    ar: "E".repeat(43),
    cid: "bafkreievilcid12345678901234567890abcdef",
  });
  const hijackRes = await processProtocolMemo(
    state,
    hijackFcMemo,
    "HijackTx",
    mockFetch,
    { signers: [attacker.pubkey], committerAddresses: [committer.pubkey] },
  );
  assert(!hijackRes.ok && hijackRes.reason === "already_committed", "fc hijack must fail");
  assert(
    state.comments[commentId1].appId === "extension" &&
      state.comments[commentId1].cid === cid1 &&
      state.comments[commentId1].merkleRoot === merkleRoot &&
      state.comments[commentId1].commitTxSignature === "SimBatchTxSig1111",
    "Committed comment metadata must never be overwritten",
  );

  // Genuine permissionless fc from arbitrary wallet MUST succeed
  const validFcMemo = JSON.stringify({
    p: "comment-protocol",
    v: 1,
    t: "fc",
    app: "extension",
    id: fcCommentId,
    ar: arFcTx,
    cid: fcCid,
  });
  const fcRes = await processProtocolMemo(
    state,
    validFcMemo,
    "SimForceCommentTxSig",
    mockFetch,
    { signers: [voter1.pubkey], committerAddresses: [committer.pubkey] },
  );
  assert(fcRes.kind === "fc" && fcRes.ok, `Valid fc failed: ${JSON.stringify(fcRes)}`);

  // 4. Permissionless Force-Include Vote (`t: "fv"`) + cidHash check + strict ISO timestamp order
  const vote1 = signVote(voter1, {
    comment_id: commentId1,
    comment_cid_hash: cidHash1,
    value: 1,
    created_at: "2026-12-21T15:05:00Z",
    nonce: "fv-nonce-1",
  });
  const fvMemo1 = JSON.stringify({
    p: "comment-protocol",
    v: 1,
    t: "fv",
    cid: vote1.comment_id,
    cch: vote1.comment_cid_hash,
    val: vote1.value,
    w: vote1.voter,
    n: vote1.nonce,
    ts: vote1.created_at,
    c: vote1.client,
    s: vote1.signature,
  });
  const fvRes1 = await processProtocolMemo(
    state,
    fvMemo1,
    "SimForceVoteTxSig1",
    mockFetch,
    { signers: [voter1.pubkey], committerAddresses: [committer.pubkey] },
  );
  assert(fvRes1.kind === "fv" && fvRes1.ok, `Force-vote failed: ${JSON.stringify(fvRes1)}`);

  // Vote with later millisecond ISO timestamp ("...00.999Z" > "...00Z") MUST supersede
  const vote1Flip = signVote(voter1, {
    comment_id: commentId1,
    comment_cid_hash: cidHash1,
    value: -1,
    created_at: "2026-12-21T15:05:00.999Z",
    nonce: "fv-nonce-2",
  });
  assert(
    ingestVerifiedVote(state, vote1Flip).ok,
    "ISO millisecond timestamp 15:05:00.999Z must beat 15:05:00Z",
  );
  // Flip back to +1 at even later timestamp
  const vote1Back = signVote(voter1, {
    comment_id: commentId1,
    comment_cid_hash: cidHash1,
    value: 1,
    created_at: "2026-12-21T15:06:00.000Z",
    nonce: "fv-nonce-3",
  });
  assert(ingestVerifiedVote(state, vote1Back).ok, "Later vote must apply");

  // Wrong comment_cid_hash vote MUST be rejected
  const badCidVote = signVote(voter2, {
    comment_id: commentId1,
    comment_cid_hash: sha256Hex("wrong-cid"),
    value: 1,
    created_at: "2026-12-21T15:06:00.000Z",
    nonce: "bad-cch",
  });
  assert(
    !ingestVerifiedVote(state, badCidVote).ok,
    "Vote with wrong comment_cid_hash must be rejected",
  );

  // Self-vote MUST be rejected
  const selfVote = signVote(author, {
    comment_id: commentId1,
    comment_cid_hash: cidHash1,
    value: 1,
    created_at: "2026-12-21T15:06:00.000Z",
    nonce: "self-vote",
  });
  assert(!ingestVerifiedVote(state, selfVote).ok, "Self-vote must be rejected");

  // 5. Signed Action Batch (`t: "actions"`): vote + forged delete + valid delete + moderation
  const batchVote2 = signVote(voter2, {
    comment_id: commentId1,
    comment_cid_hash: cidHash1,
    value: 1,
    created_at: "2026-12-21T15:07:00.000Z",
    nonce: "ab-vote-1",
  });
  const forgedDelete = signDelete(attacker, {
    comment_id: commentId1,
    comment_cid_hash: cidHash1,
    created_at: "2026-12-21T15:07:01.000Z",
    nonce: "forged-del-1",
  });
  const realDelete = signDelete(author, {
    comment_id: commentId2,
    comment_cid_hash: cidHash2,
    created_at: "2026-12-21T15:07:02.000Z",
    nonce: "real-del-1",
  });
  const modHide = signModeration(moderator, {
    comment_id: fcCommentId,
    action: "hide",
    note: "spam",
    created_at: "2026-12-21T15:07:03.000Z",
    nonce: "mod-1",
  });
  const modUnhide = signModeration(moderator, {
    comment_id: fcCommentId,
    action: "unhide",
    note: "appeal approved",
    created_at: "2026-12-21T15:07:04.000Z",
    nonce: "mod-2",
  });
  const actionLeaves = [
    { leafIndex: 0, kind: "vote", action: batchVote2 },
    { leafIndex: 1, kind: "delete", action: forgedDelete },
    { leafIndex: 2, kind: "delete", action: realDelete },
    { leafIndex: 3, kind: "moderation", action: modHide },
    { leafIndex: 4, kind: "moderation", action: modUnhide },
  ];
  const actionRoot = buildMerkleTree(
    actionLeaves.map((l) => leafHashForAction(l.action)),
  ).root.toString("hex");
  mockArtifacts[arActionsTx] = {
    version: 1,
    schema: "comment-protocol-action-batch.v1",
    appId: "extension",
    merkleRoot: actionRoot,
    leaves: actionLeaves,
  };

  // Unauthorized actions memo MUST fail
  const actionsMemo = JSON.stringify({
    p: "comment-protocol",
    v: 1,
    t: "actions",
    app: "extension",
    b: "2",
    n: actionLeaves.length,
    r: actionRoot,
    ar: arActionsTx,
  });
  const unauthActionsRes = await processProtocolMemo(
    state,
    actionsMemo,
    "UnauthActionsTx",
    mockFetch,
    { signers: [attacker.pubkey], committerAddresses: [committer.pubkey] },
  );
  assert(
    unauthActionsRes.kind === "actions_unauthorized",
    "Unauthorized actions batch must be rejected",
  );

  // Tampered Merkle root MUST fail
  const badRootActionsMemo = JSON.stringify({
    p: "comment-protocol",
    v: 1,
    t: "actions",
    app: "extension",
    b: "2",
    n: actionLeaves.length,
    r: "0".repeat(64),
    ar: arActionsTx,
  });
  const badRootRes = await processProtocolMemo(
    state,
    badRootActionsMemo,
    "BadRootActionsTx",
    mockFetch,
    { signers: [committer.pubkey], committerAddresses: [committer.pubkey] },
  );
  assert(
    badRootRes.kind === "actions_root_mismatch",
    "Tampered actions Merkle root must be rejected",
  );

  // Authorized actions batch MUST succeed
  const actionsRes = await processProtocolMemo(
    state,
    actionsMemo,
    "SimActionsTxSig",
    mockFetch,
    { signers: [committer.pubkey], committerAddresses: [committer.pubkey] },
  );
  assert(
    actionsRes.kind === "actions" && actionsRes.ok && actionsRes.applied === 4,
    `Actions batch failed (expected 4 applied, forged delete rejected): ${JSON.stringify(actionsRes)}`,
  );
  assert(!state.comments[commentId1].deleted, "Forged delete must not delete comment1");
  assert(state.comments[commentId2].deleted && state.comments[commentId2].hidden, "Author delete must hide comment2");
  assert(!state.comments[fcCommentId].hidden, "Moderation unhide after hide must restore fcComment");

  // 6. Daily Tally Receipt (`t: "tally"`) verification
  const epochDate = "2026-12-21";
  const poolHash = sha256Hex("domain:example.com");
  const tallyInputs = [
    `c:extension:${merkleRoot}`,
    `a:extension:${actionRoot}`,
  ].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const dailyVoteRoot = buildMerkleTree(
    tallyInputs.map((e) => Buffer.from(sha256Hex(`daily-root-leaf:${e}`), "hex")),
  ).root.toString("hex");
  mockArtifacts[arTallyTx] = {
    version: 1,
    schema: "comment-protocol-tally-receipt.v1",
    epochDate,
    topicType: "domain",
    topicKey: "example.com",
    poolHash,
    dailyVoteRoot,
    commentBatches: [{ appId: "extension", merkleRoot }],
    actionBatches: [{ appId: "extension", merkleRoot: actionRoot }],
    top30: [{ commentId: commentId1, score: 3 }],
  };
  const tallyMemo = JSON.stringify({
    p: "comment-protocol",
    v: 1,
    t: "tally",
    ph: poolHash.slice(0, 16),
    e: epochDate,
    vr: dailyVoteRoot,
    n: 1,
    ar: arTallyTx,
  });
  const unauthTally = await processProtocolMemo(
    state,
    tallyMemo,
    "UnauthTallyTx",
    mockFetch,
    { signers: [attacker.pubkey], committerAddresses: [committer.pubkey] },
  );
  assert(unauthTally.kind === "tally_unauthorized", "Unauthorized tally must be rejected");
  const validTally = await processProtocolMemo(
    state,
    tallyMemo,
    "SimTallyTx",
    mockFetch,
    { signers: [committer.pubkey], committerAddresses: [committer.pubkey] },
  );
  assert(validTally.kind === "tally" && validTally.ok, `Valid tally failed: ${JSON.stringify(validTally)}`);

  // 7. Solana v0 ALT + inner instruction (CPI) + meta.err extraction
  const cpiPayload = JSON.stringify({ p: "comment-protocol", v: 1, t: "ping" });
  const v0Tx = {
    meta: {
      err: null,
      loadedAddresses: { writable: [], readonly: [SOLANA_MEMO_PROGRAM_ID] },
      innerInstructions: [
        {
          index: 0,
          instructions: [
            { programIdIndex: 1, data: base58Encode(Buffer.from(cpiPayload, "utf8")) },
          ],
        },
      ],
    },
    transaction: {
      message: {
        accountKeys: [{ pubkey: committer.pubkey, signer: true, writable: true }],
        instructions: [],
      },
    },
  };
  const extractedMemos = extractMemosFromRpcTx(v0Tx);
  assert(
    extractedMemos.length === 1 && extractedMemos[0] === cpiPayload,
    "v0 ALT + innerInstruction memo extraction failed",
  );
  assert(
    extractSignersFromRpcTx(v0Tx)[0] === committer.pubkey,
    "Signer extraction failed",
  );
  assert(
    extractMemosFromRpcTx({ ...v0Tx, meta: { ...v0Tx.meta, err: { InstructionError: [0, "Custom"] } } }).length === 0,
    "Failed tx (meta.err) must produce zero memos",
  );

  // 8. Thread & HTTP route hardening checks (prototype leak, 405, 400, /proof parity)
  const thread = buildThreadTree(state, targetHash, "extension");
  assert(
    thread.length === 2 &&
      thread[0].id === commentId1 &&
      thread[0].score === 3 &&
      thread[1].id === fcCommentId,
    `Unexpected thread output: ${JSON.stringify(thread)}`,
  );

  const mockHttpCall = (method, reqUrl, headers = {}) => {
    let statusCode = 0;
    let resHeaders = {};
    let body = "";
    const res = {
      writeHead(code, h) {
        statusCode = code;
        resHeaders = h || {};
      },
      end(chunk) {
        if (chunk) body += String(chunk);
      },
    };
    handleRequest(state, { method, url: reqUrl, headers }, res);
    return { statusCode, headers: resHeaders, body, json: body ? JSON.parse(body) : null };
  };

  assert(
    mockHttpCall("GET", "/api/v1/comment/constructor/proof").statusCode === 404,
    "Prototype property 'constructor' must return 404",
  );
  assert(
    mockHttpCall("GET", `/api/v1/comment/${commentId2}/proof`).statusCode === 404,
    "Deleted comment /proof must return 404",
  );
  const proof1 = mockHttpCall("GET", `/api/v1/comment/${commentId1}/proof`);
  assert(
    proof1.statusCode === 200 &&
      proof1.json.verified === true &&
      proof1.json.verifiedOnChain === true &&
      proof1.json.origin === "direct" &&
      proof1.json.batchId === "1" &&
      proof1.json.manifestCid === manifestCid &&
      proof1.json.solanaRecord === SOLANA_MEMO_PROGRAM_ID &&
      proof1.json.object?.signature === signedComment1.signature,
    `Batch /proof parity failed: ${JSON.stringify(proof1.json)}`,
  );
  const proofFc = mockHttpCall("GET", `/api/v1/comment/${fcCommentId}/proof`);
  assert(
    proofFc.statusCode === 200 &&
      proofFc.json.verified === true &&
      proofFc.json.verifiedOnChain === true &&
      proofFc.json.origin === "direct" &&
      proofFc.json.solanaRecord === SOLANA_MEMO_PROGRAM_ID &&
      proofFc.json.object?.signature === signedFcComment.signature,
    `Force-include /proof parity failed: ${JSON.stringify(proofFc.json)}`,
  );
  assert(
    mockHttpCall("POST", "/health").statusCode === 405,
    "POST must be rejected with 405",
  );
  assert(
    mockHttpCall("HEAD", "/health").statusCode === 200 &&
      mockHttpCall("HEAD", "/health").body === "",
    "HEAD /health must return 200 with empty body",
  );
  assert(
    mockHttpCall("GET", "/api/v1/pools/%E0%A4%A/x/receipts").statusCode === 400,
    "Malformed percent-encoding must return 400 instead of crashing",
  );
  assert(
    mockHttpCall("GET", "/health", { host: "[invalid:::host" }).statusCode === 200,
    "Malformed Host header must not crash URL parsing",
  );

  // 15. Verify RPC URL, ARWEAVE_GATEWAY, QuickNode/Alchemy path & wss:// + cause error redaction
  const prevRpc = process.env.SOLANA_RPC_URL;
  const prevArweave = process.env.ARWEAVE_GATEWAY_URL;
  try {
    process.env.SOLANA_RPC_URL =
      "https://user:pass@mainnet.helius-rpc.com/v1?api-key=secret-helius-token#frag";
    process.env.ARWEAVE_GATEWAY_URL =
      "https://aruser:arpass@ar-gateway.example.com/v2/arweave-secret-token?api-key=ar-key#h";
    assert(
      redactRpcUrl(process.env.SOLANA_RPC_URL) === "https://mainnet.helius-rpc.com",
      "redactRpcUrl must return strictly parsed.origin (stripping credentials, pathname, query, and hash)",
    );
    assert(
      redactRpcUrl(
        "https://bold-frost.solana-mainnet.quiknode.pro/0123456789abcdef0123456789abcdef01234567/",
      ) === "https://bold-frost.solana-mainnet.quiknode.pro",
      "redactRpcUrl must strip QuickNode path tokens",
    );
    assert(
      redactRpcUrl("https://solana-mainnet.g.alchemy.com/v2/alchemy-secret-key-999") ===
        "https://solana-mainnet.g.alchemy.com",
      "redactRpcUrl must strip Alchemy path tokens",
    );
    assert(
      redactRpcUrl("wss://u:p@mainnet.helius-rpc.com/ws/token123?api-key=ws-secret") ===
        "wss://mainnet.helius-rpc.com",
      "redactRpcUrl must strip wss:// credentials, pathname, and query",
    );

    const nestedErr = new Error(
      "RPC request failed at https://solana-mainnet.g.alchemy.com/v2/alch-secret-42",
      {
        cause: new Error(
          "socket hang up wss://user:pass@bold-frost.quiknode.pro/qn-secret-99/?api-key=qkey#f",
        ),
      },
    );
    const redactedErr = redactRpcError(nestedErr);
    assert(
      !redactedErr.includes("alch-secret-42") &&
        !redactedErr.includes("qn-secret-99") &&
        !redactedErr.includes("qkey") &&
        !redactedErr.includes("user:pass") &&
        redactedErr.includes("https://solana-mainnet.g.alchemy.com/[REDACTED]") &&
        redactedErr.includes("wss://bold-frost.quiknode.pro/[REDACTED]") &&
        redactedErr.includes("cause:"),
      `redactRpcError leaked secrets or missed wss:///cause: ${redactedErr}`,
    );

    const healthRedacted = mockHttpCall("GET", "/health");
    assert(
      healthRedacted.statusCode === 200 &&
        healthRedacted.json.solanaRpc === "https://mainnet.helius-rpc.com" &&
        healthRedacted.json.arweaveGateway === "https://ar-gateway.example.com" &&
        !healthRedacted.body.includes("secret-helius-token") &&
        !healthRedacted.body.includes("arweave-secret-token") &&
        !healthRedacted.body.includes("ar-key") &&
        !healthRedacted.body.includes("user:pass") &&
        !healthRedacted.body.includes("aruser:arpass"),
      `GET /health leaked RPC or Arweave secrets: ${healthRedacted.body}`,
    );
    const statsRedacted = mockHttpCall("GET", "/api/v1/stats");
    assert(
      statsRedacted.statusCode === 200 &&
        statsRedacted.json.solanaRpc === "https://mainnet.helius-rpc.com" &&
        statsRedacted.json.arweaveGateway === "https://ar-gateway.example.com" &&
        !statsRedacted.body.includes("secret-helius-token") &&
        !statsRedacted.body.includes("arweave-secret-token"),
      `GET /api/v1/stats leaked RPC or Arweave secrets: ${statsRedacted.body}`,
    );
  } finally {
    if (prevRpc === undefined) {
      delete process.env.SOLANA_RPC_URL;
    } else {
      process.env.SOLANA_RPC_URL = prevRpc;
    }
    if (prevArweave === undefined) {
      delete process.env.ARWEAVE_GATEWAY_URL;
    } else {
      process.env.ARWEAVE_GATEWAY_URL = prevArweave;
    }
  }

  // 16. Same-slot paginationToken resume + empty filtered page non-break (H-V4-01)
  {
    const syncState = createEmptyState();
    const watchAddr = committer.pubkey;
    syncState.lastSlots[watchAddr] = 777;

    const sameSlotComment1 = signComment(author, {
      target: { type: "url", id: targetId },
      target_hash: targetHash,
      body: "Same-slot page 1 comment",
      created_at: "2026-12-21T16:00:00.000Z",
      nonce: "same-slot-1",
    });
    const sameSlotId1 = computeContentAddressedCommentId(sameSlotComment1);
    const sameSlotAr1 = "F".repeat(43);

    const sameSlotComment2 = signComment(voter1, {
      target: { type: "url", id: targetId },
      target_hash: targetHash,
      body: "Same-slot page 3 comment after empty page 2",
      created_at: "2026-12-21T16:00:01.000Z",
      nonce: "same-slot-2",
    });
    const sameSlotId2 = computeContentAddressedCommentId(sameSlotComment2);
    const sameSlotAr2 = "G".repeat(43);

    const makeFcTx = (sig, slot, signerPub, id, ar) => ({
      slot,
      meta: { err: null },
      transaction: {
        signatures: [sig],
        message: {
          accountKeys: [{ pubkey: signerPub, signer: true, writable: true }],
          instructions: [
            {
              programId: SOLANA_MEMO_PROGRAM_ID,
              parsed: JSON.stringify({ p: "comment-protocol", v: 1, t: "fc", app: "extension", id, ar }),
            },
          ],
        },
      },
    });

    const tx1 = makeFcTx("SameSlotSig1", 777, author.pubkey, sameSlotId1, sameSlotAr1);
    const tx2 = makeFcTx("SameSlotSig2", 777, voter1.pubkey, sameSlotId2, sameSlotAr2);

    const receivedTokens = [];
    const pagedRpcFn = async (method, params) => {
      assert(method === "getTransactionsForAddress", `Unexpected method ${method}`);
      const tok = params[1]?.paginationToken ?? null;
      receivedTokens.push(tok);
      if (tok === null) {
        return { data: [tx1], paginationToken: "tok_empty_page_2" };
      }
      if (tok === "tok_empty_page_2") {
        // Empty filtered page with non-null paginationToken MUST keep paginating!
        return { data: [], paginationToken: "tok_page_3" };
      }
      if (tok === "tok_page_3") {
        return { data: [tx2], paginationToken: null };
      }
      throw new Error(`Unexpected paginationToken: ${tok}`);
    };
    const pagedFetcher = async ({ arweaveTxId }) => {
      if (arweaveTxId === sameSlotAr1) return { status: "ok", data: sameSlotComment1, daSource: "arweave" };
      if (arweaveTxId === sameSlotAr2) return { status: "ok", data: sameSlotComment2, daSource: "arweave" };
      return { status: "permanent", reason: "HTTP 404" };
    };

    // Cycle 1 hits maxPages=2 -> processes page 1 (tx1) and empty page 2, persisting tok_page_3
    const c1 = await syncAddress(syncState, watchAddr, {
      rpcFn: pagedRpcFn,
      fetcher: pagedFetcher,
      maxPages: 2,
    });
    assert(
      c1.mode === "helius_gta" &&
        c1.dirty &&
        Object.hasOwn(syncState.comments, sameSlotId1) &&
        !Object.hasOwn(syncState.comments, sameSlotId2) &&
        syncState.paginationTokens[watchAddr]?.paginationToken === "tok_page_3",
      `Same-slot paginationToken persistence failed: ${JSON.stringify(syncState.paginationTokens)}`,
    );

    // Cycle 2 resumes from tok_page_3 -> ingests tx2 and clears paginationTokens[watchAddr]
    const c2 = await syncAddress(syncState, watchAddr, {
      rpcFn: pagedRpcFn,
      fetcher: pagedFetcher,
      maxPages: 2,
    });
    assert(
      c2.mode === "helius_gta" &&
        c2.dirty &&
        Object.hasOwn(syncState.comments, sameSlotId2) &&
        !Object.hasOwn(syncState.paginationTokens, watchAddr) &&
        receivedTokens[2] === "tok_page_3",
      `Same-slot paginationToken resume failed: tokens=${JSON.stringify(receivedTokens)}`,
    );
  }

  // 17. Permanent 404 fc_missing_da non-stall + dead-lettering after bounded transient retries (H-V4-01)
  {
    const daState = createEmptyState();
    const watchAddr = committer.pubkey;
    const bogusFcId = sha256Hex("bogus-404-fc");
    const bogusAr = "H".repeat(43);
    const validAfterComment = signComment(author, {
      target: { type: "url", id: targetId },
      target_hash: targetHash,
      body: "Valid comment immediately following bogus 404 fc",
      created_at: "2026-12-21T16:10:00.000Z",
      nonce: "after-404-1",
    });
    const validAfterId = computeContentAddressedCommentId(validAfterComment);
    const validAfterAr = "I".repeat(43);

    const permMemo = JSON.stringify({
      p: "comment-protocol",
      v: 1,
      t: "fc",
      app: "extension",
      id: bogusFcId,
      ar: bogusAr,
    });
    const permRes = await processProtocolMemo(
      daState,
      permMemo,
      "Direct404Tx",
      async () => ({ status: "permanent", httpStatus: 404, reason: "HTTP 404" }),
    );
    assert(
      permRes.kind === "fc_missing_da" && permRes.transient === false,
      `Permanent 404 fc_missing_da must return transient:false, got ${JSON.stringify(permRes)}`,
    );

    const txBogus = {
      slot: 800,
      meta: { err: null },
      transaction: {
        signatures: ["Bogus404Sig"],
        message: {
          accountKeys: [{ pubkey: attacker.pubkey, signer: true, writable: true }],
          instructions: [{ programId: SOLANA_MEMO_PROGRAM_ID, parsed: permMemo }],
        },
      },
    };
    const txValid = {
      slot: 801,
      meta: { err: null },
      transaction: {
        signatures: ["ValidAfter404Sig"],
        message: {
          accountKeys: [{ pubkey: author.pubkey, signer: true, writable: true }],
          instructions: [
            {
              programId: SOLANA_MEMO_PROGRAM_ID,
              parsed: JSON.stringify({
                p: "comment-protocol",
                v: 1,
                t: "fc",
                app: "extension",
                id: validAfterId,
                ar: validAfterAr,
              }),
            },
          ],
        },
      },
    };

    await syncAddress(daState, watchAddr, {
      rpcFn: async () => ({ data: [txBogus, txValid], paginationToken: null }),
      fetcher: async ({ arweaveTxId }) => {
        if (arweaveTxId === validAfterAr) {
          return { status: "ok", data: validAfterComment, daSource: "arweave" };
        }
        return { status: "permanent", httpStatus: 404, reason: "HTTP 404" };
      },
    });
    assert(
      Object.hasOwn(daState.seenTxs, "Bogus404Sig") &&
        Object.hasOwn(daState.comments, validAfterId) &&
        daState.cursors[watchAddr] === "ValidAfter404Sig" &&
        daState.lastSlots[watchAddr] === 801,
      "Permanent 404 fc memo must not stall sync or block subsequent txs",
    );

    // Dead-lettering after MAX_TX_RETRIES consecutive transient failures
    const txFlaky = {
      slot: 802,
      meta: { err: null },
      transaction: {
        signatures: ["Flaky503Sig"],
        message: {
          accountKeys: [{ pubkey: attacker.pubkey, signer: true, writable: true }],
          instructions: [
            {
              programId: SOLANA_MEMO_PROGRAM_ID,
              parsed: JSON.stringify({
                p: "comment-protocol",
                v: 1,
                t: "fc",
                app: "extension",
                id: sha256Hex("flaky-503"),
                ar: "J".repeat(43),
              }),
            },
          ],
        },
      },
    };
    const transientFetcher = async () => ({ status: "transient", httpStatus: 503, reason: "HTTP 503" });
    const flakyRpc = async () => ({ data: [txFlaky], paginationToken: null });
    for (let attempt = 1; attempt < MAX_TX_RETRIES; attempt++) {
      await syncAddress(daState, watchAddr, { rpcFn: flakyRpc, fetcher: transientFetcher });
      assert(
        daState.retryCounts["Flaky503Sig"] === attempt &&
          !Object.hasOwn(daState.seenTxs, "Flaky503Sig") &&
          daState.lastSlots[watchAddr] === 801,
        `Attempt ${attempt} should keep retrying without advancing slot`,
      );
    }
    await syncAddress(daState, watchAddr, { rpcFn: flakyRpc, fetcher: transientFetcher });
    assert(
      Object.hasOwn(daState.seenTxs, "Flaky503Sig") &&
        !Object.hasOwn(daState.retryCounts, "Flaky503Sig") &&
        daState.lastSlots[watchAddr] === 802,
      "Tx must dead-letter after MAX_TX_RETRIES transient failures so sync unblocks",
    );
  }

  // 18. Transient Helius GTA non-skip, standard_rpc reachedUntil gap protection, legacy slot seed, pruning & orphan vote cap
  {
    const watchAddr = committer.pubkey;

    // 18a. Transient Helius 429 or generic "unsupported" error MUST rethrow (never fall back to standard_rpc)
    const transientState = createEmptyState();
    transientState.lastSlots[watchAddr] = 900;
    let calledGetSigs = false;
    let transientThrew = false;
    try {
      await syncAddress(transientState, watchAddr, {
        rpcFn: async (method) => {
          if (method === "getTransactionsForAddress") {
            throw new Error("Solana RPC HTTP 429 (https://mainnet.helius-rpc.com)");
          }
          if (method === "getSignaturesForAddress") {
            calledGetSigs = true;
          }
          return [];
        },
      });
    } catch {
      transientThrew = true;
    }
    assert(
      transientThrew && !calledGetSigs && transientState.lastSlots[watchAddr] === 900,
      "Transient Helius GTA error must rethrow without falling back to standard_rpc or advancing lastSlot",
    );
    assert(
      !isUnsupportedRpcMethodError(new Error("Solana RPC error: unsupported parameter encoding")) &&
        isUnsupportedRpcMethodError(Object.assign(new Error("Method not found"), { rpcCode: -32601 })) &&
        isUnsupportedRpcMethodError(new Error("Unknown method: getTransactionsForAddress")),
      "isUnsupportedRpcMethodError must not match generic 'unsupported' errors",
    );

    // 18b. Legacy state with cursor and no lastSlot seeds lastSlots[addr] via getSignatureStatuses
    const legacyState = createEmptyState();
    legacyState.cursors[watchAddr] = "LegacyCursorSig";
    const legacyMethods = [];
    const legacyRes = await syncAddress(legacyState, watchAddr, {
      rpcFn: async (method, params) => {
        legacyMethods.push(method);
        if (method === "getSignatureStatuses") {
          assert(params[0]?.[0] === "LegacyCursorSig", "getSignatureStatuses must query cursor");
          return { value: [{ slot: 950 }] };
        }
        if (method === "getTransactionsForAddress") {
          assert(params[1]?.filters?.slot?.gte === 950, "GTA must start at seeded slot 950");
          return { data: [], paginationToken: null };
        }
        throw new Error(`Unexpected legacy method: ${method}`);
      },
    });
    assert(
      legacyRes.mode === "helius_gta" &&
        legacyState.lastSlots[watchAddr] === 950 &&
        legacyMethods.join(",") === "getSignatureStatuses,getTransactionsForAddress",
      `Legacy slot seeding failed: ${JSON.stringify(legacyMethods)}`,
    );

    // 18c. standard_rpc with cursor must NOT advance cursor/lastSlot when maxPages stops before until
    const gapState = createEmptyState();
    gapState.cursors[watchAddr] = "OldCursor";
    gapState.lastSlots[watchAddr] = 1000;
    const fullPage = Array.from({ length: SIG_PAGE_LIMIT }, (_, idx) => ({
      signature: `GapSig_${idx}`,
      slot: 1200 - idx,
      err: { Custom: 1 },
    }));
    await syncAddress(gapState, watchAddr, {
      allowHeliusGta: false,
      maxPages: 1,
      rpcFn: async (method) => {
        if (method === "getSignaturesForAddress") return fullPage;
        throw new Error(`Unexpected method: ${method}`);
      },
    });
    assert(
      gapState.cursors[watchAddr] === "OldCursor" && gapState.lastSlots[watchAddr] === 1000,
      "standard_rpc must not advance cursor/lastSlot past unscanned gap when !reachedUntil",
    );

    // 18d. pruneSeenTxs removes entries older than minTrackedSlot - 64 and enforces hard cap
    const pruneState = createEmptyState();
    pruneState.lastSlots[watchAddr] = 500;
    pruneState.seenTxs.oldSig = { slot: 400, ts: 1 };
    pruneState.seenTxs.keepSig1 = { slot: 436, ts: 2 };
    pruneState.seenTxs.keepSig2 = { slot: 499, ts: 3 };
    pruneState.seenTxs.keepSig3 = { slot: 500, ts: 4 };
    pruneSeenTxs(pruneState, 2);
    assert(
      !Object.hasOwn(pruneState.seenTxs, "oldSig") &&
        !Object.hasOwn(pruneState.seenTxs, "keepSig1") &&
        Object.hasOwn(pruneState.seenTxs, "keepSig2") &&
        Object.hasOwn(pruneState.seenTxs, "keepSig3"),
      `pruneSeenTxs failed: ${JSON.stringify(pruneState.seenTxs)}`,
    );

    // 18e. Orphan vote cap blocks unbounded votes targeting unknown comment_ids
    const orphanState = createEmptyState();
    for (let i = 0; i < 2; i++) {
      const ov = signVote(voter1, {
        comment_id: sha256Hex(`unknown-comment-${i}`),
        comment_cid_hash: sha256Hex(`unknown-cid-${i}`),
        value: 1,
        created_at: "2026-12-21T17:00:00.000Z",
        nonce: `orphan-${i}`,
      });
      assert(
        ingestVerifiedVote(orphanState, ov, { maxOrphanVotes: 2 }).ok,
        `Orphan vote ${i} within cap should succeed`,
      );
    }
    const overCapVote = signVote(voter1, {
      comment_id: sha256Hex("unknown-comment-overcap"),
      comment_cid_hash: sha256Hex("unknown-cid-overcap"),
      value: 1,
      created_at: "2026-12-21T17:00:01.000Z",
      nonce: "orphan-overcap",
    });
    const overCapRes = ingestVerifiedVote(orphanState, overCapVote, { maxOrphanVotes: 2 });
    assert(
      !overCapRes.ok && overCapRes.reason === "orphan_vote_cap_reached",
      `Orphan vote beyond cap must be rejected: ${JSON.stringify(overCapRes)}`,
    );
  }

  // 19. Non-duplication of raw `object` payloads, SQLite WAL persistence, dirty-flag skipping & legacy JSON migration
  {
    // 19a. In-memory comment records must NOT duplicate raw `object` blobs while `/proof` stays lossless
    assert(
      !Object.hasOwn(state.comments[commentId1], "object"),
      "In-memory comment record must not retain duplicate raw `object` payload",
    );
    assert(
      verifyCanonicalComment(proof1.json.object) &&
        computeContentAddressedCommentId(proof1.json.object) === commentId1,
      "Reconstructed `/proof` object must verify cryptographically and match content-addressed commentId",
    );
    const singleCommentResp = mockHttpCall("GET", `/api/v1/comment/${commentId1}`);
    assert(
      singleCommentResp.statusCode === 200 &&
        singleCommentResp.json.id === commentId1 &&
        !Object.hasOwn(singleCommentResp.json, "object"),
      `GET /api/v1/comment/:id parity failed: ${JSON.stringify(singleCommentResp.json)}`,
    );

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cp-indexer-sqlite-test-"));
    try {
      const dbPath = path.join(tmpDir, "indexer.sqlite");
      const sqliteState = loadState(dbPath, path.join(tmpDir, "nonexistent.json"));
      const db = getStateDb(sqliteState);
      assert(db instanceof IndexerDb, "loadState must attach IndexerDb");

      // Verify WAL PRAGMAs
      const jm = String(db.getPragma("journal_mode")?.journal_mode || "").toLowerCase();
      const cacheSize = Number(db.getPragma("cache_size")?.cache_size);
      assert(jm === "wal", `Expected SQLite journal_mode=wal, got ${jm}`);
      assert(cacheSize === -16000, `Expected SQLite cache_size=-16000, got ${cacheSize}`);

      // Verify SQLite schema has NO duplicate raw `object` column on comments
      const commentCols = db.db
        .prepare("PRAGMA table_info(comments)")
        .all()
        .map((c) => c.name);
      assert(
        !commentCols.includes("object") && !commentCols.includes("raw_object"),
        `comments table must not store raw object blobs: ${commentCols.join(",")}`,
      );

      // Ingest full batch + fc + actions + tally into SQLite-backed state
      const sqlBatchRes = await processProtocolMemo(
        sqliteState,
        batchMemo,
        "SqlBatchTxSig",
        mockFetch,
        { signers: [committer.pubkey], committerAddresses: [committer.pubkey] },
      );
      assert(sqlBatchRes.ok && sqlBatchRes.ingested === 2, "SQLite batch ingest failed");

      const sqlFcRes = await processProtocolMemo(
        sqliteState,
        validFcMemo,
        "SqlFcTxSig",
        mockFetch,
        { signers: [voter1.pubkey], committerAddresses: [committer.pubkey] },
      );
      assert(sqlFcRes.ok, "SQLite fc ingest failed");

      const sqlFvRes = await processProtocolMemo(
        sqliteState,
        fvMemo1,
        "SqlFvTxSig",
        mockFetch,
        { signers: [voter1.pubkey], committerAddresses: [committer.pubkey] },
      );
      assert(sqlFvRes.ok, "SQLite fv ingest failed");

      const sqlActionsRes = await processProtocolMemo(
        sqliteState,
        actionsMemo,
        "SqlActionsTxSig",
        mockFetch,
        { signers: [committer.pubkey], committerAddresses: [committer.pubkey] },
      );
      assert(sqlActionsRes.ok && sqlActionsRes.applied === 4, "SQLite actions ingest failed");

      const sqlTallyRes = await processProtocolMemo(
        sqliteState,
        tallyMemo,
        "SqlTallyTxSig",
        mockFetch,
        { signers: [committer.pubkey], committerAddresses: [committer.pubkey] },
      );
      assert(sqlTallyRes.ok, "SQLite tally ingest failed");

      // Confirm V8 heap stays empty for entity collections in SQLite mode
      assert(
        Object.keys(sqliteState.comments).length === 0 &&
          Object.keys(sqliteState.votes).length === 0 &&
          Object.keys(sqliteState.batches).length === 0 &&
          sqliteState.receipts.length === 0,
        "SQLite mode must not mirror entities into in-memory maps",
      );

      // Verify dirty-flag skipping on idle syncOnce ticks!
      const watchAddr = committer.pubkey;
      const syncComment = signComment(voter2, {
        target: { type: "url", id: targetId },
        target_hash: targetHash,
        body: "SQLite WAL syncOnce test comment",
        created_at: "2026-12-21T18:00:00.000Z",
        nonce: "sqlite-sync-1",
      });
      const syncCommentId = computeContentAddressedCommentId(syncComment);
      const syncAr = "K".repeat(43);
      const syncTx = {
        slot: 12345,
        meta: { err: null },
        transaction: {
          signatures: ["SqlSyncTx1"],
          message: {
            accountKeys: [{ pubkey: voter2.pubkey, signer: true, writable: true }],
            instructions: [
              {
                programId: SOLANA_MEMO_PROGRAM_ID,
                parsed: JSON.stringify({
                  p: "comment-protocol",
                  v: 1,
                  t: "fc",
                  app: "extension",
                  id: syncCommentId,
                  ar: syncAr,
                }),
              },
            ],
          },
        },
      };
      const syncFetcher = async ({ arweaveTxId }) =>
        arweaveTxId === syncAr
          ? { status: "ok", data: syncComment, daSource: "arweave" }
          : { status: "permanent", reason: "HTTP 404" };

      // Active tick: ingests syncTx -> MUST save
      const activeTick = await syncOnce(sqliteState, {
        watchAddresses: [watchAddr],
        rpcFn: async () => ({ data: [syncTx], paginationToken: null }),
        fetcher: syncFetcher,
      });
      assert(
        activeTick.synced && activeTick.dirty && activeTick.saved,
        `Active syncOnce tick must save: ${JSON.stringify(activeTick)}`,
      );

      // Idle tick (no new txs, same cursor/slot): MUST perform ZERO SQLite writes!
      const writesBeforeIdle = db.writeOps;
      let idleSaveCalls = 0;
      const idleTick = await syncOnce(sqliteState, {
        watchAddresses: [watchAddr],
        rpcFn: async () => ({ data: [syncTx], paginationToken: null }),
        fetcher: syncFetcher,
        saveFn: async (...args) => {
          idleSaveCalls += 1;
          return saveState(...args);
        },
      });
      assert(
        idleTick.synced &&
          !idleTick.dirty &&
          !idleTick.saved &&
          idleSaveCalls === 0 &&
          db.writeOps === writesBeforeIdle,
        `Idle syncOnce tick must skip writes: tick=${JSON.stringify(idleTick)}, writes=${db.writeOps - writesBeforeIdle}`,
      );

      // Empty idle tick: also ZERO writes
      const emptyIdleTick = await syncOnce(sqliteState, {
        watchAddresses: [watchAddr],
        rpcFn: async () => ({ data: [], paginationToken: null }),
        fetcher: syncFetcher,
        saveFn: async (...args) => {
          idleSaveCalls += 1;
          return saveState(...args);
        },
      });
      assert(
        emptyIdleTick.synced &&
          !emptyIdleTick.dirty &&
          !emptyIdleTick.saved &&
          idleSaveCalls === 0 &&
          db.writeOps === writesBeforeIdle,
        `Empty idle syncOnce tick must skip writes: writes=${db.writeOps - writesBeforeIdle}`,
      );

      // Cursor/slot-only advance (non-protocol tx): dirty=false, saved=true
      const noopSlotTx = {
        slot: 12346,
        meta: { err: null },
        transaction: {
          signatures: ["SqlNoopSlotTx2"],
          message: {
            accountKeys: [{ pubkey: voter2.pubkey, signer: true, writable: true }],
            instructions: [],
          },
        },
      };
      const slotAdvanceTick = await syncOnce(sqliteState, {
        watchAddresses: [watchAddr],
        rpcFn: async () => ({ data: [noopSlotTx], paginationToken: null }),
        fetcher: syncFetcher,
      });
      assert(
        slotAdvanceTick.synced &&
          !slotAdvanceTick.dirty &&
          slotAdvanceTick.saved &&
          sqliteState.lastSlots[watchAddr] === 12346,
        `Cursor/slot advance must persist metadata: ${JSON.stringify(slotAdvanceTick)}`,
      );

      // Close and reopen SQLite DB to verify durable WAL persistence + HTTP on-demand queries
      db.close();
      const reopened = loadState(dbPath, path.join(tmpDir, "nonexistent.json"));
      const reopenedDb = getStateDb(reopened);
      try {
        assert(
          reopened.cursors[watchAddr] === "SqlNoopSlotTx2" &&
            reopened.lastSlots[watchAddr] === 12346,
          "Reopened SQLite state must restore cursors and lastSlots",
        );

        const callSqlHttp = (method, reqUrl) => {
          let statusCode = 0;
          let body = "";
          const res = {
            writeHead(code) {
              statusCode = code;
            },
            end(chunk) {
              if (chunk) body += String(chunk);
            },
          };
          handleRequest(reopened, { method, url: reqUrl }, res);
          return { statusCode, json: body ? JSON.parse(body) : null };
        };

        const sqlStats = callSqlHttp("GET", "/api/v1/stats");
        assert(
          sqlStats.statusCode === 200 &&
            sqlStats.json.storage === "sqlite-wal" &&
            sqlStats.json.counts.comments === 4 &&
            sqlStats.json.counts.votes === 2 &&
            sqlStats.json.counts.batches === 1 &&
            sqlStats.json.counts.receipts === 1,
          `Unexpected SQLite /api/v1/stats: ${JSON.stringify(sqlStats.json)}`,
        );

        const sqlThread = callSqlHttp("GET", `/api/v1/thread/${targetHash}?appId=extension`);
        assert(
          sqlThread.statusCode === 200 &&
            sqlThread.json.comments.length === 3 &&
            sqlThread.json.comments[0].id === commentId1 &&
            sqlThread.json.comments[0].score === 3 &&
            sqlThread.json.comments[1].id === fcCommentId &&
            sqlThread.json.comments[2].id === syncCommentId,
          `Unexpected SQLite thread query: ${JSON.stringify(sqlThread.json)}`,
        );

        const sqlComment = callSqlHttp("GET", `/api/v1/comment/${commentId1}`);
        assert(
          sqlComment.statusCode === 200 && sqlComment.json.score === 3,
          `Unexpected SQLite /api/v1/comment/:id: ${JSON.stringify(sqlComment.json)}`,
        );
        assert(
          callSqlHttp("GET", `/api/v1/comment/${commentId2}`).statusCode === 404,
          "Deleted comment must return 404 from SQLite",
        );

        const sqlProof = callSqlHttp("GET", `/api/v1/comment/${commentId1}/proof`);
        assert(
          sqlProof.statusCode === 200 &&
            sqlProof.json.verifiedOnChain === true &&
            sqlProof.json.batchId === "1" &&
            sqlProof.json.manifestCid === manifestCid &&
            verifyCanonicalComment(sqlProof.json.object) &&
            computeContentAddressedCommentId(sqlProof.json.object) === commentId1,
          `SQLite /proof verification failed: ${JSON.stringify(sqlProof.json)}`,
        );

        const sqlReceipts = callSqlHttp("GET", "/api/v1/pools/domain/example.com/receipts");
        assert(
          sqlReceipts.statusCode === 200 && sqlReceipts.json.receipts.length === 1,
          `SQLite receipts query failed: ${JSON.stringify(sqlReceipts.json)}`,
        );

        // SQLite pruneSeenTxs & orphan vote cap verification
        reopenedDb.upsertSeenTx("OldSqlSig", 100, 1);
        reopenedDb.upsertSeenTx("KeepSqlSig", 12340, 2);
        const prunedCount = pruneSeenTxs(reopened, 50);
        assert(
          prunedCount >= 1 &&
            !reopenedDb.hasSeenTx("OldSqlSig") &&
            reopenedDb.hasSeenTx("KeepSqlSig"),
          `SQLite pruneSeenTxs failed: pruned=${prunedCount}`,
        );

        const sqlOrphanVote = signVote(voter1, {
          comment_id: sha256Hex("sqlite-orphan-comment"),
          comment_cid_hash: sha256Hex("sqlite-orphan-cid"),
          value: 1,
          created_at: "2026-12-21T19:00:00.000Z",
          nonce: "sqlite-orphan-1",
        });
        assert(
          ingestVerifiedVote(reopened, sqlOrphanVote, { maxOrphanVotes: 1 }).ok,
          "First SQLite orphan vote within cap should succeed",
        );
        const sqlOverCapVote = signVote(voter2, {
          comment_id: sha256Hex("sqlite-orphan-comment-2"),
          comment_cid_hash: sha256Hex("sqlite-orphan-cid-2"),
          value: 1,
          created_at: "2026-12-21T19:00:01.000Z",
          nonce: "sqlite-orphan-2",
        });
        const sqlOverCapRes = ingestVerifiedVote(reopened, sqlOverCapVote, { maxOrphanVotes: 1 });
        assert(
          !sqlOverCapRes.ok && sqlOverCapRes.reason === "orphan_vote_cap_reached",
          `SQLite orphan vote cap must reject overflow: ${JSON.stringify(sqlOverCapRes)}`,
        );
      } finally {
        reopenedDb.close();
      }

      // 19b. Legacy indexer-state.json one-time migration (with legacy duplicated `object` stripped!)
      const legacyJsonPath = path.join(tmpDir, "legacy-indexer-state.json");
      const migratedDbPath = path.join(tmpDir, "migrated.sqlite");
      const legacyPayload = {
        ...state,
        cursors: { [watchAddr]: "LegacyJsonCursorSig" },
        lastSlots: { [watchAddr]: 55555 },
        comments: {
          ...state.comments,
          [commentId1]: {
            ...state.comments[commentId1],
            object: signedComment1, // simulate pre-migration duplicated raw object blob
          },
        },
      };
      fs.writeFileSync(legacyJsonPath, JSON.stringify(legacyPayload), "utf8");

      const migratedState = loadState(migratedDbPath, legacyJsonPath);
      const migratedDb = getStateDb(migratedState);
      try {
        assert(
          !fs.existsSync(legacyJsonPath) && fs.existsSync(`${legacyJsonPath}.migrated`),
          "Legacy indexer-state.json must be archived to .migrated after SQLite import",
        );
        assert(
          migratedState.cursors[watchAddr] === "LegacyJsonCursorSig" &&
            migratedState.lastSlots[watchAddr] === 55555,
          "Migrated cursors/lastSlots mismatch",
        );
        const migratedCounts = migratedDb.getCounts();
        assert(
          migratedCounts.comments === 3 &&
            migratedCounts.votes === 2 &&
            migratedCounts.batches === 1 &&
            migratedCounts.receipts === 1,
          `Migrated counts mismatch: ${JSON.stringify(migratedCounts)}`,
        );
        const migratedComment = migratedDb.getComment(commentId1);
        assert(
          migratedComment &&
            !Object.hasOwn(migratedComment, "object") &&
            computeContentAddressedCommentId(reconstructCanonicalComment(migratedComment)) ===
              commentId1,
          "Migrated comment must strip raw `object` blob while keeping lossless reconstruction",
        );
      } finally {
        migratedDb.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // 20. Audit v5 SQLite WAL hardening (H-22, H-23, M-20, M-21, M-22, M-23, L-9)
  {
    const tmpDir2 = fs.mkdtempSync(path.join(os.tmpdir(), "cp-indexer-v5-test-"));
    try {
      const dbPath2 = path.join(tmpDir2, "v5.sqlite");
      const v5State = loadState(dbPath2, path.join(tmpDir2, "missing.json"));
      const v5Db = getStateDb(v5State);
      try {
        // M-21: Verify wal_autocheckpoint and journal_size_limit PRAGMAs
        const autoCkpt = Number(v5Db.getPragma("wal_autocheckpoint")?.wal_autocheckpoint);
        const jSizeLimit = Number(v5Db.getPragma("journal_size_limit")?.journal_size_limit);
        assert(autoCkpt === 1000, `Expected wal_autocheckpoint=1000, got ${autoCkpt}`);
        assert(
          jSizeLimit === 67108864,
          `Expected journal_size_limit=67108864, got ${jSizeLimit}`,
        );

        // L-9: getPragma rejects SQL injection / non-identifier names
        let pragmaThrew = false;
        try {
          v5Db.getPragma("journal_mode; DROP TABLE comments;");
        } catch {
          pragmaThrew = true;
        }
        assert(pragmaThrew, "getPragma must reject unsafe pragma names");

        // H-22: Failed BEGIN IMMEDIATE must NOT corrupt _txDepth
        const origExec = v5Db.db.exec.bind(v5Db.db);
        let injectedFail = false;
        v5Db.db.exec = (sql) => {
          if (!injectedFail && sql === "BEGIN IMMEDIATE") {
            injectedFail = true;
            throw new Error("SQLITE_BUSY: database is locked");
          }
          return origExec(sql);
        };
        let beginThrew = false;
        try {
          v5Db.transaction(() => {
            v5Db.setMeta("should_not_exist", "1");
          });
        } catch {
          beginThrew = true;
        }
        v5Db.db.exec = origExec;
        assert(
          beginThrew && v5Db._txDepth === 0 && v5Db.getMeta("should_not_exist") === null,
          `H-22 failed: beginThrew=${beginThrew}, _txDepth=${v5Db._txDepth}`,
        );
        // Subsequent transaction must still run atomically (and roll back on throw)
        let rollbackThrew = false;
        try {
          v5Db.transaction(() => {
            v5Db.setMeta("rolled_back_key", "temp");
            throw new Error("boom");
          });
        } catch {
          rollbackThrew = true;
        }
        assert(
          rollbackThrew && v5Db._txDepth === 0 && v5Db.getMeta("rolled_back_key") === null,
          "Transaction rollback must still work after prior BEGIN IMMEDIATE error",
        );

        // M-20: Extra target keys + falsy-but-present fields survive SQLite & memory JSON round-trip
        const extraUnsigned = {
          protocol: "comment-protocol",
          schema: "comment.v1",
          author: author.pubkey,
          target: { type: "url", id: targetId, title: "Target Extra Title", section: 42 },
          target_hash: targetHash,
          parent: null,
          body: "Comment with extra target keys & falsy fields",
          body_format: "",
          comment_kind: "",
          agent_did: "",
          created_at: "2026-12-22T10:00:00.000Z",
          nonce: "m20-extra-1",
          client: "community-indexer-test",
        };
        const extraMsg = [
          "COMMENT_PROTOCOL_COMMENT_V1",
          extraUnsigned.schema,
          extraUnsigned.author,
          extraUnsigned.target_hash,
          extraUnsigned.parent ?? "",
          sha256Hex(extraUnsigned.body),
          extraUnsigned.created_at,
          extraUnsigned.nonce,
          extraUnsigned.client,
        ].join("\n");
        const extraSigned = {
          ...extraUnsigned,
          signature: base58Encode(
            ed25519Sign(null, Buffer.from(extraMsg, "utf8"), author.privateKey),
          ),
        };
        const extraId = computeContentAddressedCommentId(extraSigned);
        const extraCid = `Qm${"Z".repeat(44)}`;
        const extraIngest = ingestVerifiedComment(v5State, extraSigned, {
          appId: "extension",
          commentId: extraId,
          cid: extraCid,
        });
        assert(extraIngest.ok, `M-20 SQLite ingest failed: ${JSON.stringify(extraIngest)}`);
        const fetchedExtra = v5Db.getComment(extraId);
        const reconstructedExtra = reconstructCanonicalComment(fetchedExtra);
        assert(
          reconstructedExtra.target.title === "Target Extra Title" &&
            reconstructedExtra.target.section === 42 &&
            reconstructedExtra.body_format === "" &&
            reconstructedExtra.comment_kind === "" &&
            reconstructedExtra.agent_did === "" &&
            computeContentAddressedCommentId(reconstructedExtra) === extraId,
          `M-20 SQLite lossless reconstruction failed: ${JSON.stringify(reconstructedExtra)}`,
        );

        // Verify memory-fallback JSON serialization preserves `_canonicalExtras` while HTTP strips it
        const memExtraState = createEmptyState();
        assert(
          ingestVerifiedComment(memExtraState, extraSigned, {
            appId: "extension",
            commentId: extraId,
            cid: extraCid,
          }).ok,
          "M-20 memory ingest failed",
        );
        const memRoundTrip = JSON.parse(JSON.stringify(memExtraState));
        const memReconstructed = reconstructCanonicalComment(memRoundTrip.comments[extraId]);
        assert(
          computeContentAddressedCommentId(memReconstructed) === extraId,
          `M-20 memory JSON round-trip lost canonical extras: ${JSON.stringify(memReconstructed)}`,
        );
        const memThread = buildThreadTree(memRoundTrip, targetHash, "extension");
        assert(
          memThread.length === 1 && !Object.hasOwn(memThread[0], "_canonicalExtras"),
          "buildThreadTree must strip _canonicalExtras from public response",
        );

        // M-23 (RAM leak): recomputeCommentScores clears STATE_DIRTY_COMMENT_IDS even outside syncOnce
        recomputeCommentScores(v5State, new Set([extraId]));
        assert(
          getDirtyCommentIdsCount(v5State) === 0,
          `M-23 failed: dirty IDs leaked (${getDirtyCommentIdsCount(v5State)})`,
        );

        // M-23 (O(1) orphan vote tracking): orphan vote increments counter; arriving comment clears it
        const lateComment = signComment(author, {
          target: { type: "url", id: targetId },
          target_hash: targetHash,
          body: "Late-arriving comment for orphan vote test",
          created_at: "2026-12-22T10:05:00.000Z",
          nonce: "m23-late-1",
        });
        const lateId = computeContentAddressedCommentId(lateComment);
        const lateCid = `Qm${"L".repeat(44)}`;
        const lateCidHash = sha256Hex(lateCid);
        const orphanVoteBeforeComment = signVote(voter1, {
          comment_id: lateId,
          comment_cid_hash: lateCidHash,
          value: 1,
          created_at: "2026-12-22T10:06:00.000Z",
          nonce: "m23-orphan-vote-1",
        });
        assert(
          ingestVerifiedVote(v5State, orphanVoteBeforeComment, { maxOrphanVotes: 5 }).ok,
          "Orphan vote before comment should succeed",
        );
        assert(
          v5Db.countOrphanVotesCapped(5) === 1,
          `Expected orphan_vote_count=1, got ${v5Db.countOrphanVotesCapped(5)}`,
        );
        assert(
          ingestVerifiedComment(v5State, lateComment, {
            appId: "extension",
            commentId: lateId,
            cid: lateCid,
          }).ok,
          "Late comment ingest failed",
        );
        assert(
          v5Db.countOrphanVotesCapped(5) === 0,
          `Expected orphan_vote_count=0 after comment arrival, got ${v5Db.countOrphanVotesCapped(5)}`,
        );

        // H-23: Mid-batch syncAddress error + gracefulShutdownFlush never lose dirty scores
        const h23Vote = signVote(voter2, {
          comment_id: lateId,
          comment_cid_hash: lateCidHash,
          value: 1,
          created_at: "2026-12-22T10:07:00.000Z",
          nonce: "h23-vote-1",
        });
        const h23Tx1 = {
          slot: 20001,
          meta: { err: null },
          transaction: {
            signatures: ["H23Tx1"],
            message: {
              accountKeys: [{ pubkey: voter2.pubkey, signer: true, writable: true }],
              instructions: [
                {
                  programId: SOLANA_MEMO_PROGRAM_ID,
                  parsed: JSON.stringify({
                    p: "comment-protocol",
                    v: 1,
                    t: "fv",
                    w: h23Vote.voter,
                    cid: h23Vote.comment_id,
                    cch: h23Vote.comment_cid_hash,
                    val: h23Vote.value,
                    ts: h23Vote.created_at,
                    n: h23Vote.nonce,
                    c: h23Vote.client,
                    s: h23Vote.signature,
                  }),
                },
              ],
            },
          },
        };
        const h23Tx2 = {
          slot: 20002,
          meta: { err: null },
          transaction: {
            signatures: ["H23Tx2"],
            message: {
              accountKeys: [{ pubkey: voter2.pubkey, signer: true, writable: true }],
              instructions: [
                {
                  programId: SOLANA_MEMO_PROGRAM_ID,
                  parsed: JSON.stringify({
                    p: "comment-protocol",
                    v: 1,
                    t: "fc",
                    id: sha256Hex("throw-mid-batch"),
                    ar: "M".repeat(43),
                  }),
                },
              ],
            },
          },
        };
        let midBatchThrew = false;
        try {
          await syncAddress(v5State, committer.pubkey, {
            rpcFn: async () => ({ data: [h23Tx1, h23Tx2], paginationToken: null }),
            fetcher: async () => {
              throw new Error("Simulated mid-batch crash");
            },
          });
        } catch {
          midBatchThrew = true;
        }
        assert(
          midBatchThrew &&
            v5Db.getComment(lateId)?.score === 3 &&
            getDirtyCommentIdsCount(v5State) === 0,
          `H-23 mid-batch flush failed: midBatchThrew=${midBatchThrew}, score=${v5Db.getComment(lateId)?.score}, dirty=${getDirtyCommentIdsCount(v5State)}`,
        );

        // Verify gracefulShutdownFlush drains queued dirty comment scores before close
        const h23Vote2 = signVote(voter2, {
          comment_id: lateId,
          comment_cid_hash: lateCidHash,
          value: -1,
          created_at: "2026-12-22T10:08:00.000Z",
          nonce: "h23-vote-2",
        });
        assert(ingestVerifiedVote(v5State, h23Vote2).ok, "H-23 second vote ingest failed");
        assert(getDirtyCommentIdsCount(v5State) === 1, "Expected 1 queued dirty comment ID before shutdown");
        await gracefulShutdownFlush(v5State, { closeDb: false });
        assert(
          getDirtyCommentIdsCount(v5State) === 0 && v5Db.getComment(lateId)?.score === 1,
          `H-23 shutdown flush failed: dirty=${getDirtyCommentIdsCount(v5State)}, score=${v5Db.getComment(lateId)?.score}`,
        );

        // L-9: Stale delete must NOT overwrite newer delete metadata or flip persist dirty
        const newerDel = signDelete(author, {
          comment_id: lateId,
          comment_cid_hash: lateCidHash,
          created_at: "2026-12-22T11:00:00.000Z",
          nonce: "del-newer",
        });
        const olderDel = signDelete(author, {
          comment_id: lateId,
          comment_cid_hash: lateCidHash,
          created_at: "2026-12-22T10:50:00.000Z",
          nonce: "del-older",
        });
        assert(ingestVerifiedDelete(v5State, newerDel).ok, "Newer delete must succeed");
        const staleDelRes = ingestVerifiedDelete(v5State, olderDel);
        const deletedComment = v5Db.getComment(lateId);
        assert(
          !staleDelRes.ok &&
            staleDelRes.reason === "stale_delete" &&
            deletedComment?.deletedAt === newerDel.created_at &&
            deletedComment?.deleteSignature === newerDel.signature,
          `L-9 stale delete guard failed: res=${JSON.stringify(staleDelRes)}, deletedAt=${deletedComment?.deletedAt}`,
        );
      } finally {
        v5Db.close();
      }

      // M-22: Corrupt/malformed entries in legacy JSON must be skipped without crashing startup
      const badLegacyPath = path.join(tmpDir2, "corrupt-legacy.json");
      const badLegacyDbPath = path.join(tmpDir2, "corrupt-migrated.sqlite");
      fs.writeFileSync(
        badLegacyPath,
        JSON.stringify({
          version: 1,
          comments: {
            badMissingSig: {
              id: "bad-1",
              targetHash,
              authorWallet: author.pubkey,
              body: "Missing signature & nonce",
              createdAt: "2026-12-22T00:00:00.000Z",
            },
            [commentId1]: state.comments[commentId1],
          },
          votes: {
            badVote: { comment_id: commentId1, value: 1 }, // missing signature/nonce/voter
          },
          receipts: [
            { txSignature: "BadReceiptNoPoolHash", epochDate: "2026-12-22" }, // missing poolHash
          ],
        }),
        "utf8",
      );
      const recoveredState = loadState(badLegacyDbPath, badLegacyPath);
      const recoveredDb = getStateDb(recoveredState);
      try {
        const counts = recoveredDb.getCounts();
        assert(
          counts.comments === 1 && counts.votes === 0 && counts.receipts === 0,
          `M-22 migration should skip malformed rows & keep valid comment: ${JSON.stringify(counts)}`,
        );
      } finally {
        recoveredDb.close();
      }
    } finally {
      fs.rmSync(tmpDir2, { recursive: true, force: true });
    }
  }

  console.log(
    `[indexer self-test] PASS — verified base58 edge cases, batch + actions (vote/delete/mod) + fc + fv + tally + v0 ALT/CPI + spoofing/prototype/HTTP/RPC-redaction/paginationToken/permanent-404/dead-letter/transient-GTA/gap-guard/pruning + SQLite WAL/dirty-write-skip/non-duplicated-object/legacy-JSON-migration + Audit v5 (H-22/H-23/M-20/M-21/M-22/M-23/L-9) hardening, score=${thread[0].score}`,
  );
}

async function runSyncLoop(state) {
  if (shuttingDown) return;
  await syncOnce(state);
  if (!shuttingDown) {
    syncTimer = setTimeout(() => void runSyncLoop(state), SYNC_INTERVAL_MS);
    syncTimer.unref?.();
  }
}

export async function gracefulShutdownFlush(state, { timeoutMs = 3_000, closeDb = true } = {}) {
  if (activeSyncPromise) {
    let timer = null;
    try {
      await Promise.race([
        activeSyncPromise.catch(() => {}),
        new Promise((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  try {
    flushDirtyCommentScores(state);
  } catch (err) {
    console.warn("[indexer] Failed to flush dirty comment scores on shutdown:", redactRpcError(err));
  }
  try {
    saveStateSync(state);
  } catch (err) {
    console.warn("[indexer] Failed to save state on shutdown:", redactRpcError(err));
  }
  if (closeDb) {
    try {
      getStateDb(state)?.close();
    } catch (err) {
      console.warn("[indexer] Failed to close SQLite DB cleanly:", redactRpcError(err));
    }
  }
}

function registerShutdownHandlers(server, state) {
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[indexer] Received ${signal}, shutting down gracefully...`);
    if (syncTimer) {
      clearTimeout(syncTimer);
      syncTimer = null;
    }
    const forceTimer = setTimeout(() => process.exit(0), 5_000);
    forceTimer.unref?.();
    await new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      const serverTimer = setTimeout(done, 1_500);
      serverTimer.unref?.();
      server.close(() => {
        clearTimeout(serverTimer);
        done();
      });
    });
    await gracefulShutdownFlush(state, { timeoutMs: 3_000, closeDb: true });
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

const isMainModule =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
  if (process.argv.includes("--self-test")) {
    runSelfTest().catch((err) => {
      console.error("[indexer self-test] FAIL:", err);
      process.exit(1);
    });
  } else {
    const state = loadState();
    const server = startServer(state);
    registerShutdownHandlers(server, state);
    void runSyncLoop(state);
  }
}
