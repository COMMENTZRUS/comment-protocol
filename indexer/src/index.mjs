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

const SOLANA_MEMO_PROGRAM_ID = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
const PORT = Number(process.env.PORT || 8787);
const DATA_DIR = process.env.DATA_DIR || path.resolve(process.cwd(), "data");
const STATE_FILE = path.join(DATA_DIR, "indexer-state.json");
const DEFAULT_SOLANA_RPC_URL = "https://api.mainnet-beta.solana.com";

export function getSolanaRpcUrl() {
  return process.env.SOLANA_RPC_URL?.trim() || DEFAULT_SOLANA_RPC_URL;
}

/**
 * Strips query parameters (e.g. Helius `?api-key=...`), hash fragments, and
 * embedded basic-auth credentials from a Solana RPC URL before exposing it in
 * `/health`, `/api/v1/stats`, or logs.
 */
export function redactRpcUrl(rawUrl) {
  const trimmed = typeof rawUrl === "string" ? rawUrl.trim() : "";
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    const pathname = parsed.pathname === "/" ? "" : parsed.pathname;
    return `${parsed.origin}${pathname}`;
  } catch {
    return trimmed
      .replace(/\/\/[^/@\s]+@/g, "//")
      .replace(/[?#].*$/, "");
  }
}

/** Redacts embedded RPC query strings, credentials, and `api-key` params from error text. */
export function redactRpcError(err) {
  const raw = err instanceof Error ? err.message : String(err);
  return raw
    .replace(/(https?:\/\/)[^/@\s]+@/gi, "$1")
    .replace(/(https?:\/\/[^\s?#"'<>]+)[?#][^\s"'<>]*/gi, "$1?[REDACTED]")
    .replace(/([?&]api[-_]?key=)[^&\s"'<>]+/gi, "$1[REDACTED]");
}
const ARWEAVE_GATEWAY = (
  process.env.ARWEAVE_GATEWAY_URL || "https://arweave.net"
).replace(/\/+$/, "");
const IPFS_GATEWAY = (
  process.env.IPFS_GATEWAY_URL || "https://gateway.pinata.cloud/ipfs"
).replace(/\/+$/, "");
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
export const SYNTHETIC_CID_RE = /^bafy[a-f0-9]{56,}$/;
const VALID_ARWEAVE_TX_RE = /^[A-Za-z0-9_-]{43}$/;
const VALID_IPFS_CID_RE = /^[a-zA-Z0-9]{16,128}$/;
const SIG_PAGE_LIMIT = 100;
const MAX_SIG_PAGES = 10;

// Non-serialized per-state targetHash -> Set<commentId> index for O(thread) queries
const TARGET_INDEXES = new WeakMap();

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
    seenTxs: {},
    comments: {}, // commentId -> CommentRecord
    votes: {}, // `${voter}:${commentId}` -> VoteRecord
    deletes: {}, // commentId -> DeleteRecord
    moderations: {}, // commentId -> latest ModerationRecord
    batches: {}, // merkleRoot -> BatchRecord
    receipts: [], // DailyTallyReceipt summaries
  };
}

function loadState() {
  try {
    if (fs.existsSync(STATE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
      return { ...createEmptyState(), ...parsed };
    }
  } catch (err) {
    console.warn("[indexer] Failed to read existing state, starting fresh:", err.message);
  }
  return createEmptyState();
}

async function saveState(state) {
  await fsp.mkdir(DATA_DIR, { recursive: true });
  const tmp = `${STATE_FILE}.${process.pid}.${Date.now()}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(state), "utf8");
  await fsp.rename(tmp, STATE_FILE);
}

function saveStateSync(state) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = `${STATE_FILE}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state), "utf8");
  fs.renameSync(tmp, STATE_FILE);
}

export async function fetchJsonWithTimeout(
  url,
  timeoutMs = 12_000,
  maxBytes = MAX_DA_BYTES,
) {
  const res = await fetch(url, {
    headers: { Accept: "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    return null;
  }
  const contentLengthHeader = res.headers.get("content-length");
  if (contentLengthHeader !== null) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
  }
  let text;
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
            return null;
          }
          chunks.push(value);
        }
      }
    } finally {
      reader.releaseLock();
    }
    text = Buffer.concat(chunks, total).toString("utf8");
  } else {
    text = await res.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) return null;
  }
  return JSON.parse(text);
}

async function fetchProtocolArtifact({ arweaveTxId, ipfsCid, maxBytes = MAX_DA_BYTES }) {
  if (typeof arweaveTxId === "string" && VALID_ARWEAVE_TX_RE.test(arweaveTxId)) {
    try {
      const fromAr = await fetchJsonWithTimeout(
        `${ARWEAVE_GATEWAY}/${arweaveTxId}`,
        12_000,
        maxBytes,
      );
      if (fromAr) return { data: fromAr, daSource: "arweave" };
    } catch {
      /* fallback to IPFS */
    }
  }
  if (
    typeof ipfsCid === "string" &&
    !SYNTHETIC_CID_RE.test(ipfsCid) &&
    VALID_IPFS_CID_RE.test(ipfsCid)
  ) {
    try {
      const fromIpfs = await fetchJsonWithTimeout(
        `${IPFS_GATEWAY}/${ipfsCid}`,
        12_000,
        maxBytes,
      );
      if (fromIpfs) return { data: fromIpfs, daSource: "ipfs" };
    } catch {
      /* unavailable */
    }
  }
  return null;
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
    throw new Error(`Solana RPC HTTP ${res.status} (${redactRpcUrl(rpcUrl)})`);
  }
  const body = await res.json();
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

export function recomputeCommentScores(state) {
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
}

function applyStoredActionsToComment(state, c) {
  if (state.deletes && Object.hasOwn(state.deletes, c.id)) {
    const del = state.deletes[c.id];
    if (
      del &&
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
  if (state.moderations && Object.hasOwn(state.moderations, c.id)) {
    const mod = state.moderations[c.id];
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
}

export function ingestVerifiedComment(state, comment, meta = {}) {
  if (!verifyCanonicalComment(comment)) return { ok: false, reason: "bad_sig" };
  const computedId = computeContentAddressedCommentId(comment);
  const id = meta.commentId || computedId;
  if (HEX_32_RE.test(id) && id !== computedId) {
    return { ok: false, reason: "content_id_mismatch" };
  }

  const existing = Object.hasOwn(state.comments, id) ? state.comments[id] : null;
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

  const record = {
    id,
    appId,
    targetHash: comment.target_hash,
    targetType: comment.target?.type || "url",
    targetId: comment.target?.id || "",
    authorWallet: comment.author,
    authorUsername: null,
    parentId: comment.parent ?? null,
    body: comment.body,
    bodyFormat: comment.body_format || "plain_text",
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
    commentKind: comment.comment_kind || "human",
    agentDid: comment.agent_did || null,
    hasActiveStake: false,
    categoryTag: null,
    object: existing?.object ?? comment,
  };

  applyStoredActionsToComment(state, record);
  state.comments[id] = record;
  indexCommentTarget(state, id, record.targetHash);
  return { ok: true, id };
}

export function ingestVerifiedVote(state, vote, meta = {}) {
  if (!verifyCanonicalVote(vote)) return { ok: false, reason: "bad_vote_sig" };
  if (!HEX_32_RE.test(vote.comment_cid_hash)) {
    return { ok: false, reason: "bad_cid_hash" };
  }
  if (Object.hasOwn(state.comments, vote.comment_id)) {
    const comment = state.comments[vote.comment_id];
    if (vote.voter === comment.authorWallet) {
      return { ok: false, reason: "self_vote" };
    }
    if (comment.cidHash && vote.comment_cid_hash !== comment.cidHash) {
      return { ok: false, reason: "cid_hash_mismatch" };
    }
  }
  const key = `${vote.voter}:${vote.comment_id}`;
  const prev = Object.hasOwn(state.votes, key) ? state.votes[key] : null;
  if (prev && compareActionOrder(vote, prev) <= 0) {
    return { ok: false, reason: "stale_vote" };
  }
  state.votes[key] = {
    ...vote,
    source: meta.source || "solana_anchor",
    commitTxSignature: meta.commitTxSignature || null,
    arweaveTxId: meta.arweaveTxId || null,
  };
  return { ok: true, key };
}

export function ingestVerifiedDelete(state, del, meta = {}) {
  if (!verifyCanonicalDelete(del)) return { ok: false, reason: "bad_delete_sig" };
  if (!HEX_32_RE.test(del.comment_cid_hash)) {
    return { ok: false, reason: "bad_cid_hash" };
  }
  if (!state.deletes) state.deletes = {};

  if (Object.hasOwn(state.comments, del.comment_id)) {
    const comment = state.comments[del.comment_id];
    if (del.author !== comment.authorWallet) {
      return { ok: false, reason: "author_mismatch" };
    }
    if (!comment.cidHash || del.comment_cid_hash !== comment.cidHash) {
      return { ok: false, reason: "cid_hash_mismatch" };
    }
    comment.deleted = true;
    comment.hidden = true;
    comment.deletedAt = del.created_at;
    comment.deleteSignature = del.signature;
  }

  const prev = Object.hasOwn(state.deletes, del.comment_id)
    ? state.deletes[del.comment_id]
    : null;
  if (!prev || compareActionOrder(del, prev) > 0) {
    state.deletes[del.comment_id] = {
      ...del,
      source: meta.source || "solana_action_batch",
      commitTxSignature: meta.commitTxSignature || null,
      arweaveTxId: meta.arweaveTxId || null,
    };
  }
  return { ok: true, commentId: del.comment_id };
}

export function ingestVerifiedModeration(state, mod, meta = {}) {
  if (!verifyCanonicalModeration(mod)) return { ok: false, reason: "bad_mod_sig" };
  if (!state.moderations) state.moderations = {};

  const prev = Object.hasOwn(state.moderations, mod.comment_id)
    ? state.moderations[mod.comment_id]
    : null;
  if (prev && compareActionOrder(mod, prev) <= 0) {
    return { ok: false, reason: "stale_moderation" };
  }

  state.moderations[mod.comment_id] = {
    ...mod,
    source: meta.source || "solana_action_batch",
    commitTxSignature: meta.commitTxSignature || null,
    arweaveTxId: meta.arweaveTxId || null,
  };

  if (Object.hasOwn(state.comments, mod.comment_id)) {
    const comment = state.comments[mod.comment_id];
    if (mod.action === "hide") {
      comment.hidden = true;
    } else if (mod.action === "unhide" && !comment.deleted) {
      comment.hidden = false;
    } else if (mod.action === "warn") {
      comment.warned = true;
    }
    comment.moderationAction = mod.action;
  }

  return { ok: true, commentId: mod.comment_id, action: mod.action };
}

function isAuthorizedCommitter(options = {}) {
  const allowSet = options.committerAddresses
    ? new Set(options.committerAddresses)
    : COMMITTER_ADDRESS_SET;
  const signers = Array.isArray(options.signers) ? options.signers : [];
  return signers.some((s) => typeof s === "string" && allowSet.has(s));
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
    if (!artifact?.data) return { kind: "fc_missing_da", ok: false, transient: true };
    const res = ingestVerifiedComment(state, artifact.data, {
      appId: typeof memo.app === "string" && memo.app.trim() ? memo.app.trim() : "extension",
      commentId: memo.id,
      cid: validCid || "",
      arweaveTxId: validAr || null,
      commitTxSignature: txSig,
      source: "solana_force_include",
      forceIncludeTxSig: txSig,
    });
    if (!deferRescore && res.ok) recomputeCommentScores(state);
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
    if (!deferRescore && res.ok) recomputeCommentScores(state);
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
    if (!receipt || typeof receipt !== "object") {
      return { kind: "tally_missing_da", ok: false, transient: true };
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
    const expectedPoolHash = sha256Hex(`${receipt.topicType}:${receipt.topicKey}`);
    if (
      !expectedPoolHash.startsWith(memo.ph) ||
      (receipt.poolHash !== undefined && receipt.poolHash !== expectedPoolHash)
    ) {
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
    if (computedDailyVoteRoot !== memo.vr) {
      return {
        kind: "tally_root_mismatch",
        ok: false,
        expected: memo.vr,
        computed: computedDailyVoteRoot,
      };
    }

    const entry = {
      txSignature: txSig,
      epochDate: memo.e,
      poolHash: expectedPoolHash,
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
    const dupIdx = state.receipts.findIndex((r) => r.txSignature === txSig);
    if (dupIdx >= 0) state.receipts[dupIdx] = entry;
    else state.receipts.push(entry);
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
    if (!bundle || !Array.isArray(bundle.leaves) || bundle.leaves.length === 0) {
      return { kind: "actions_missing_da", ok: false, transient: true };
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

    let applied = 0;
    for (const leaf of bundle.leaves) {
      if (leaf.kind === "vote") {
        const res = ingestVerifiedVote(state, leaf.action, {
          source: "solana_action_batch",
          commitTxSignature: txSig,
          arweaveTxId: memo.ar || null,
        });
        if (res.ok) applied += 1;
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
    if (!deferRescore) recomputeCommentScores(state);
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
    if (!manifest || !Array.isArray(manifest.leaves) || manifest.leaves.length === 0) {
      return { kind: "batch_missing_da", ok: false, transient: true };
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

    state.batches[computedRoot] = {
      merkleRoot: computedRoot,
      appId: batchAppId,
      onChainBatchId: String(memo.b || ""),
      treeIdHash: manifest.treeIdHash || null,
      manifestCid: memo.m || null,
      arweaveTxId: memo.ar || null,
      commitTxSignature: txSig,
      leafCount: manifest.leaves.length,
    };

    let ingested = 0;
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
        commentObj =
          (
            await fetcher({
              arweaveTxId: leaf.arweaveTxId,
              ipfsCid: leaf.cid,
              maxBytes: MAX_COMMENT_BYTES,
            })
          )?.data || null;
        if (!commentObj) {
          transientMisses += 1;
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
      if (res.ok) ingested += 1;
    }

    if (!deferRescore) recomputeCommentScores(state);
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
  const idx = getTargetIndex(state);
  const idSet = idx.get(targetHash);
  if (!idSet || idSet.size === 0) return [];

  const matching = [];
  for (const id of idSet) {
    if (!Object.hasOwn(state.comments, id)) continue;
    const c = state.comments[id];
    if (!c || c.deleted || c.hidden) continue;
    if (appId && c.appId !== appId) continue;
    matching.push(c);
  }
  matching.sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));

  const byId = new Map();
  for (const c of matching) {
    const { object: _omitObject, ...publicFields } = c;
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
let shuttingDown = false;
let syncTimer = null;
const HELIUS_TX_PAGE_LIMIT = 100;
let heliusGtaUnsupportedRpc = null;

function isUnsupportedRpcMethodError(err) {
  if (!err) return false;
  if (typeof err === "object" && "rpcCode" in err && err.rpcCode === -32601) {
    return true;
  }
  const msg = String(err instanceof Error ? err.message : err).toLowerCase();
  return (
    msg.includes("method not found") ||
    msg.includes("not supported") ||
    msg.includes("unsupported") ||
    msg.includes("unknown method")
  );
}

async function fetchSignaturesBackToCursor(addr, cursor, rpcFn = solanaRpc) {
  const allSigs = [];
  let before;
  for (let page = 0; page < MAX_SIG_PAGES; page++) {
    const opts = { limit: SIG_PAGE_LIMIT };
    if (cursor) opts.until = cursor;
    if (before) opts.before = before;
    const sigs = await rpcFn("getSignaturesForAddress", [addr, opts]);
    if (!Array.isArray(sigs) || sigs.length === 0) break;
    allSigs.push(...sigs);
    if (sigs.length < SIG_PAGE_LIMIT) break;
    before = sigs[sigs.length - 1].signature;
  }
  return allSigs;
}

async function fetchFullTransactionsViaHelius(addr, { minSlot, rpcFn = solanaRpc } = {}) {
  const allTxs = [];
  const seenTokens = new Set();
  let paginationToken;

  for (let page = 0; page < MAX_SIG_PAGES; page++) {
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
        : undefined;

    if (!nextToken || items.length === 0 || seenTokens.has(nextToken)) {
      break;
    }
    seenTokens.add(nextToken);
    paginationToken = nextToken;
  }

  return allTxs;
}

async function ingestRpcTransaction(state, tx, sig, fetcher) {
  if (tx?.meta?.err) {
    state.seenTxs[sig] = Date.now();
    return { dirty: false, transientFailure: false };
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
    state.seenTxs[sig] = Date.now();
  }
  return { dirty, transientFailure: txHadTransientFailure };
}

/**
 * Syncs a single watched Solana address into `state`.
 * Prefers Helius `getTransactionsForAddress` (`sortOrder: "asc"`, `transactionDetails: "full"`)
 * to eliminate N+1 `getTransaction` round-trips, and falls back transparently to
 * `getSignaturesForAddress` + `getTransaction` on standard Solana RPCs.
 */
export async function syncAddress(state, addr, opts = {}) {
  const rpcFn = opts.rpcFn ?? solanaRpc;
  const fetcher = opts.fetcher ?? fetchProtocolArtifact;
  const useCustomRpcFn = Boolean(opts.rpcFn);
  const currentRpcUrl = getSolanaRpcUrl();
  const allowHeliusGta =
    opts.allowHeliusGta ??
    (process.env.HELIUS_BACKFILL_ENABLED !== "false" &&
      (useCustomRpcFn || heliusGtaUnsupportedRpc !== currentRpcUrl));

  if (!state.lastSlots || typeof state.lastSlots !== "object") {
    state.lastSlots = {};
  }

  const cursor = Object.hasOwn(state.cursors, addr) ? state.cursors[addr] : undefined;
  const lastSlot = Object.hasOwn(state.lastSlots, addr) ? state.lastSlots[addr] : undefined;

  let dirty = false;
  let contiguousSucceededSig = null;
  let contiguousSucceededSlot = undefined;
  let hitTransientFailure = false;
  let usedHeliusGta = false;

  try {
    // Use Helius ascending full-tx backfill on fresh syncs or once `lastSlots[addr]` is tracked.
    // If an older persisted state has `cursor` without `lastSlot`, run one cursor catch-up pass
    // via `getSignaturesForAddress` first to seed `lastSlots[addr]` without re-scanning from slot 0.
    const canTryHeliusGta = allowHeliusGta && (lastSlot !== undefined || !cursor);

    if (canTryHeliusGta) {
      try {
        const fullTxs = await fetchFullTransactionsViaHelius(addr, {
          minSlot: lastSlot,
          rpcFn,
        });
        usedHeliusGta = true;

        for (const tx of fullTxs) {
          if (shuttingDown) break;
          const sig =
            typeof tx?.transaction?.signatures?.[0] === "string"
              ? tx.transaction.signatures[0]
              : typeof tx?.signature === "string"
                ? tx.signature
                : null;
          if (!sig) continue;
          const slot = typeof tx?.slot === "number" ? tx.slot : undefined;

          if (Object.hasOwn(state.seenTxs, sig)) {
            if (!hitTransientFailure) {
              contiguousSucceededSig = sig;
              if (slot !== undefined) contiguousSucceededSlot = slot;
            }
            continue;
          }

          const result = await ingestRpcTransaction(state, tx, sig, fetcher);
          if (result.dirty) dirty = true;
          if (result.transientFailure) {
            hitTransientFailure = true;
          } else if (!hitTransientFailure) {
            contiguousSucceededSig = sig;
            if (slot !== undefined) contiguousSucceededSlot = slot;
          }
        }
      } catch (err) {
        if (!useCustomRpcFn && isUnsupportedRpcMethodError(err)) {
          heliusGtaUnsupportedRpc = currentRpcUrl;
        }
        // Fall back cleanly to standard getSignaturesForAddress + getTransaction below.
      }
    }

    if (!usedHeliusGta) {
      const sigs = await fetchSignaturesBackToCursor(addr, cursor, rpcFn);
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
        if (Object.hasOwn(state.seenTxs, info.signature)) {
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
          hitTransientFailure = true;
          continue;
        }
        const txSlot = typeof tx.slot === "number" ? tx.slot : slot;
        const result = await ingestRpcTransaction(state, tx, info.signature, fetcher);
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
    if (contiguousSucceededSig) {
      state.cursors[addr] = contiguousSucceededSig;
    }
    if (contiguousSucceededSlot !== undefined) {
      state.lastSlots[addr] = contiguousSucceededSlot;
    }
  }

  return { dirty, mode: usedHeliusGta ? "helius_gta" : "standard_rpc" };
}

async function syncOnce(state) {
  if (syncing || shuttingDown) return;
  syncing = true;
  let dirty = false;
  try {
    for (const addr of WATCH_ADDRESSES) {
      if (shuttingDown) break;
      try {
        const res = await syncAddress(state, addr);
        if (res.dirty) dirty = true;
      } catch (err) {
        console.warn(`[indexer] sync warning for ${addr}:`, redactRpcError(err));
      }
    }
    if (dirty) {
      recomputeCommentScores(state);
    }
    state.lastSyncAt = new Date().toISOString();
    await saveState(state);
  } catch (err) {
    console.warn("[indexer] sync cycle error:", redactRpcError(err));
  } finally {
    syncing = false;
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

  if (pathname === "/health" || pathname === "/api/v1/stats") {
    return sendJson(
      res,
      200,
      {
        ok: true,
        service: "comment-protocol-community-indexer",
        solanaRpc: redactRpcUrl(getSolanaRpcUrl()),
        arweaveGateway: ARWEAVE_GATEWAY,
        watchAddresses: WATCH_ADDRESSES,
        committerAddresses: COMMITTER_ADDRESSES,
        lastSyncAt: state.lastSyncAt,
        counts: {
          comments: Object.keys(state.comments).length,
          votes: Object.keys(state.votes).length,
          batches: Object.keys(state.batches).length,
          receipts: state.receipts.length,
        },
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

  const proofMatch = pathname.match(/^\/api\/v1\/comment\/([a-zA-Z0-9_-]{1,128})\/proof$/);
  if (proofMatch) {
    const id = proofMatch[1];
    if (!Object.hasOwn(state.comments, id)) {
      return sendJson(res, 404, { error: "Comment not found" }, {}, isHead);
    }
    const c = state.comments[id];
    if (!c || c.deleted || c.hidden) {
      return sendJson(res, 404, { error: "Comment not found" }, {}, isHead);
    }
    const batch =
      c.merkleRoot && Object.hasOwn(state.batches, c.merkleRoot)
        ? state.batches[c.merkleRoot]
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
        arweaveUrl: arweaveTxId ? `${ARWEAVE_GATEWAY}/${arweaveTxId}` : null,
        commitmentStatus: c.commitmentStatus,
        signature: c.signature,
        nonce: c.nonce,
        client: c.client,
        object: c.object ?? null,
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
    const matching = state.receipts.filter(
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

  // 15. Verify RPC URL & error redaction on /health and /api/v1/stats
  const prevRpc = process.env.SOLANA_RPC_URL;
  try {
    process.env.SOLANA_RPC_URL =
      "https://user:pass@mainnet.helius-rpc.com/v1?api-key=secret-helius-token#frag";
    assert(
      redactRpcUrl(process.env.SOLANA_RPC_URL) === "https://mainnet.helius-rpc.com/v1",
      "redactRpcUrl must strip credentials, query params, and hash",
    );
    assert(
      redactRpcUrl("https://mainnet.helius-rpc.com/?api-key=secret") ===
        "https://mainnet.helius-rpc.com",
      "redactRpcUrl must strip root trailing slash and query params",
    );
    const healthRedacted = mockHttpCall("GET", "/health");
    assert(
      healthRedacted.statusCode === 200 &&
        healthRedacted.json.solanaRpc === "https://mainnet.helius-rpc.com/v1" &&
        !healthRedacted.body.includes("secret-helius-token") &&
        !healthRedacted.body.includes("user:pass"),
      `GET /health leaked RPC secrets: ${healthRedacted.body}`,
    );
    const statsRedacted = mockHttpCall("GET", "/api/v1/stats");
    assert(
      statsRedacted.statusCode === 200 &&
        statsRedacted.json.solanaRpc === "https://mainnet.helius-rpc.com/v1" &&
        !statsRedacted.body.includes("secret-helius-token"),
      `GET /api/v1/stats leaked RPC secrets: ${statsRedacted.body}`,
    );
  } finally {
    if (prevRpc === undefined) {
      delete process.env.SOLANA_RPC_URL;
    } else {
      process.env.SOLANA_RPC_URL = prevRpc;
    }
  }

  console.log(
    `[indexer self-test] PASS — verified base58 edge cases, batch + actions (vote/delete/mod) + fc + fv + tally + v0 ALT/CPI + spoofing/prototype/HTTP/RPC-redaction hardening, score=${thread[0].score}`,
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

function registerShutdownHandlers(server, state) {
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[indexer] Received ${signal}, shutting down gracefully...`);
    if (syncTimer) {
      clearTimeout(syncTimer);
      syncTimer = null;
    }
    const forceTimer = setTimeout(() => process.exit(0), 5_000);
    forceTimer.unref?.();
    server.close(() => {
      try {
        saveStateSync(state);
      } catch (err) {
        console.warn("[indexer] Failed to save state on shutdown:", err.message);
      }
      process.exit(0);
    });
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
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
