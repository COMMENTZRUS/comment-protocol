#!/usr/bin/env node
/**
 * Independent Comment Protocol Verifier & Rebuilder (Zero Postgres / Zero API)
 *
 * Reconstructs and cryptographically verifies Comment Protocol batches, signed
 * action bundles (votes, author deletes, moderation labels), and daily Top-30
 * tally receipts directly from Solana SPL Memo v2 + public IPFS gateways.
 *
 * Verifies:
 *   1. Comment batches (`comment-protocol-batch-manifest.v1`): RFC-6962 Merkle root,
 *      `sha256(cid) === cidHash`, and Ed25519 comment signatures (`comment.v1`).
 *   2. Action batches (`comment-protocol-action-batch.v1`): RFC-6962 Merkle root and
 *      Ed25519 signatures for `vote.v1`, `delete.v1`, and `moderation.v1`.
 *   3. Daily tally receipts (`comment-protocol-tally-receipt.v1`): recomputes
 *      `dailyVoteRoot` over referenced comment + action batch roots, deduplicates
 *      `unique(voter, comment_id)` (rejecting self-votes & tombstones), and asserts
 *      the claimed Top-30 ranking matches the deterministic tally byte-for-byte.
 *
 * Usage:
 *   node scripts/verify-from-solana.mjs --self-test
 *   node scripts/verify-from-solana.mjs --tx <solanaTxSignature> [--rpc https://api.mainnet-beta.solana.com]
 *   node scripts/verify-from-solana.mjs --wallet <committerPubkey> [--limit 5] [--rpc ...]
 *   node scripts/verify-from-solana.mjs --manifest <ipfsManifestCid> [--expected-root <hex>]
 *   node scripts/verify-from-solana.mjs --actions <ipfsActionBundleCid> [--expected-root <hex>]
 *   node scripts/verify-from-solana.mjs --tally <ipfsTallyReceiptCid> [--expected-vote-root <hex>]
 */

import { createHash, createPublicKey, timingSafeEqual, verify as ed25519Verify } from "node:crypto";
import bs58 from "bs58";
import nacl from "tweetnacl";

const SOLANA_MEMO_PROGRAM_ID = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
const COMMENT_SIGNATURE_DOMAIN = "COMMENT_PROTOCOL_COMMENT_V1";
const VOTE_SIGNATURE_DOMAIN = "COMMENT_PROTOCOL_VOTE_V1";
const DELETE_SIGNATURE_DOMAIN = "COMMENT_PROTOCOL_DELETE_V1";
const MODERATION_SIGNATURE_DOMAIN = "COMMENT_PROTOCOL_MODERATION_V1";
const LEAF_DOMAIN_PREFIX = Buffer.from([0x00]);
const NODE_DOMAIN_PREFIX = Buffer.from([0x01]);
const VALID_GATEWAY_CID_RE = /^(Qm[1-9A-HJ-NP-Za-km-z]{44}|b[a-z2-7]{58,})$/;
const MAX_IPFS_RESPONSE_BYTES = 2 * 1024 * 1024; // 2 MiB hard cap on IPFS JSON fetches
const MAX_RPC_RESPONSE_BYTES = 10 * 1024 * 1024; // 10 MiB hard cap on Solana RPC responses
const DAILY_CUTOFF_UTC_SECS = 8 * 3600; // 08:00 UTC (Midnight PST)
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const ED25519_L = (1n << 252n) + 27742317777372353535851937790883648493n;
const ED25519_P = (1n << 255n) - 19n;
const ED25519_EIGHT_TORSION_HEX = new Set([
  "0100000000000000000000000000000000000000000000000000000000000000",
  "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a",
  "0000000000000000000000000000000000000000000000000000000000000080",
  "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05",
  "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc85",
  "0000000000000000000000000000000000000000000000000000000000000000",
  "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa",
]);

const IPFS_GATEWAYS = [
  (cid) => `https://gateway.pinata.cloud/ipfs/${cid}`,
  (cid) => `https://ipfs.io/ipfs/${cid}`,
  (cid) => `https://dweb.link/ipfs/${cid}`,
];

function sha256Hex(input) {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

function sortKeysDeep(value) {
  if (value !== null && typeof value === "object") {
    if (Array.isArray(value)) return value.map(sortKeysDeep);
    const out = {};
    for (const k of Object.keys(value).sort()) {
      if (value[k] !== undefined) out[k] = sortKeysDeep(value[k]);
    }
    return out;
  }
  return value;
}

function canonicalJson(obj) {
  return JSON.stringify(sortKeysDeep(obj));
}

const LOCAL_COMMENT_CID_RE = /^cpv1_[a-f0-9]{64}$/;
const CONTENT_ADDRESSED_COMMENT_ID_RE = /^[a-f0-9]{64}$/;

function isLocalCommentCid(cid) {
  return typeof cid === "string" && LOCAL_COMMENT_CID_RE.test(cid);
}

function isSyntheticCid(cid) {
  return (
    isLocalCommentCid(cid) ||
    (typeof cid === "string" &&
      cid.startsWith("bafy") &&
      cid.length >= 60 &&
      /^bafy[a-f0-9]+$/.test(cid))
  );
}

function leafHashForComment(meta) {
  return createHash("sha256")
    .update(LEAF_DOMAIN_PREFIX)
    .update(JSON.stringify(meta), "utf8")
    .digest();
}

function leafHashForAction(action) {
  return createHash("sha256")
    .update(LEAF_DOMAIN_PREFIX)
    .update(canonicalJson(action), "utf8")
    .digest();
}

function hashPair(left, right) {
  return createHash("sha256")
    .update(NODE_DOMAIN_PREFIX)
    .update(left)
    .update(right)
    .digest();
}

function buildMerkleRoot(leafBuffers) {
  if (leafBuffers.length === 0) {
    throw new Error("Cannot build Merkle tree with zero leaves");
  }
  let layer = leafBuffers.map((b) => Buffer.from(b));
  while (layer.length > 1) {
    const next = [];
    for (let i = 0; i < layer.length; i += 2) {
      const left = layer[i];
      const right = i + 1 < layer.length ? layer[i + 1] : layer[i];
      next.push(hashPair(left, right));
    }
    layer = next;
  }
  return layer[0];
}

const HEX_64_RE = /^[0-9a-f]{64}$/i;
const SINGLE_LINE_CTRL_RE = /[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;
const STRICT_RFC3339_UTC_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?Z$/;
const STRICT_EPOCH_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function maxDayOfMonth(year, month) {
  const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  if (month === 2) return isLeap ? 29 : 28;
  if (month === 4 || month === 6 || month === 9 || month === 11) return 30;
  return 31;
}

function parseEpochYyyymmdd(dateStr) {
  if (typeof dateStr !== "string") return null;
  const m = STRICT_EPOCH_DATE_RE.exec(dateStr);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (year < 2024 || year > 2100 || month < 1 || month > 12 || day < 1) return null;
  if (day > maxDayOfMonth(year, month)) return null;
  return year * 10_000 + month * 100 + day;
}

function nextEpochYyyymmdd(epochNum) {
  let year = Math.floor(epochNum / 10_000);
  let month = Math.floor((epochNum / 100) % 100);
  let day = epochNum % 100;
  const maxDay = maxDayOfMonth(year, month);
  if (day < maxDay) {
    day += 1;
  } else {
    day = 1;
    if (month < 12) {
      month += 1;
    } else {
      month = 1;
      year += 1;
    }
  }
  return year * 10_000 + month * 100 + day;
}

function parseStrictRfc3339Utc(iso) {
  if (typeof iso !== "string") return null;
  const m = STRICT_RFC3339_UTC_RE.exec(iso);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  if (
    year < 2024 ||
    year > 2100 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > maxDayOfMonth(year, month) ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    return null;
  }
  const nanos = Number((m[7] ?? "").padEnd(9, "0"));
  const epochYyyymmdd = year * 10_000 + month * 100 + day;
  const daySecs = hour * 3600 + minute * 60 + second;
  return { epochYyyymmdd, daySecs, nanos };
}

function compareParsedUtc(a, b) {
  if (a.epochYyyymmdd !== b.epochYyyymmdd) return a.epochYyyymmdd < b.epochYyyymmdd ? -1 : 1;
  if (a.daySecs !== b.daySecs) return a.daySecs < b.daySecs ? -1 : 1;
  if (a.nanos !== b.nanos) return a.nanos < b.nanos ? -1 : 1;
  return 0;
}

function epochWindowBounds(epochDateStr) {
  const epochNum = parseEpochYyyymmdd(epochDateStr);
  if (epochNum === null) {
    throw new Error(`Invalid epochDate (expected Gregorian YYYY-MM-DD): ${epochDateStr}`);
  }
  const nextDay = nextEpochYyyymmdd(epochNum);
  return {
    start: { epochYyyymmdd: epochNum, daySecs: DAILY_CUTOFF_UTC_SECS, nanos: 0 },
    end: { epochYyyymmdd: nextDay, daySecs: DAILY_CUTOFF_UTC_SECS, nanos: 0 },
  };
}

function stripWww(host) {
  return host.startsWith("www.") ? host.slice(4) : host;
}

function hostMatchesDomain(candidateHost, domainApex) {
  const normCand = stripWww(candidateHost);
  const normDom = stripWww(domainApex);
  if (!normCand || !normDom) return false;
  return normCand === normDom || normCand.endsWith(`.${normDom}`);
}

function parseHttpUrlHostAndPath(raw) {
  if (typeof raw !== "string") return null;
  const lower = raw.toLowerCase();
  let defaultPort;
  let rest;
  if (lower.startsWith("https://")) {
    defaultPort = 443;
    rest = raw.slice(8);
  } else if (lower.startsWith("http://")) {
    defaultPort = 80;
    rest = raw.slice(7);
  } else {
    return null;
  }
  const authEndMatch = rest.search(/[/?#]/);
  const authEnd = authEndMatch === -1 ? rest.length : authEndMatch;
  const authority = rest.slice(0, authEnd);
  if (!authority || authority.includes("@") || authority.includes("\\") || /\s/.test(authority)) {
    return null;
  }
  let hasNonDefaultPort = false;
  let hostRaw;
  if (authority.startsWith("[")) {
    const close = authority.indexOf("]");
    if (close === -1) return null;
    const after = authority.slice(close + 1);
    if (after) {
      if (!after.startsWith(":")) return null;
      const portStr = after.slice(1);
      if (!/^\d+$/.test(portStr)) return null;
      const port = Number(portStr);
      if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
      if (port !== defaultPort) hasNonDefaultPort = true;
    }
    hostRaw = authority.slice(0, close + 1);
  } else if (authority.includes(":")) {
    const colon = authority.indexOf(":");
    const portStr = authority.slice(colon + 1);
    if (!portStr || !/^\d+$/.test(portStr)) return null;
    const port = Number(portStr);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
    if (port !== defaultPort) hasNonDefaultPort = true;
    hostRaw = authority.slice(0, colon);
  } else {
    hostRaw = authority;
  }
  const host = hostRaw.replace(/\.+$/, "").toLowerCase();
  if (!host) return null;

  const tail = rest.slice(authEnd);
  let path = "";
  if (tail.startsWith("/")) {
    const pathEndMatch = tail.search(/[?#]/);
    path = pathEndMatch === -1 ? tail : tail.slice(0, pathEndMatch);
  }
  return { host, path, hasNonDefaultPort };
}

function resolveTopNewsBoardSlugFromPath(path) {
  const rawSegs = path.split("/").filter(Boolean);
  if (rawSegs.length === 0) return null;
  const segs = [];
  for (const s of rawSegs.slice(0, 2)) {
    try {
      segs.push(decodeURIComponent(s).toLowerCase());
    } catch {
      return null;
    }
  }
  const [first, second] = segs;
  if (first === "denizen") {
    switch (second) {
      case "good-books":
      case "open-source-ai":
      case "cool-hardware":
      case "nature":
      case "ai-agriculture":
      case "online-courses":
        return second;
      case "health-and-fitness":
      case "longevity":
      case "lo-fi-music":
        return "health-and-fitness";
      case "travel-destinations":
      case "ai-hollywood":
        return "travel-destinations";
      default:
        return null;
    }
  }
  if (first === "degen") {
    switch (second) {
      case "dark-ai":
      case "robotics":
      case "cyberhacks":
      case "gangsta-rap":
      case "politics":
      case "sportsbetting":
        return second;
      case "psychedelia":
      case "psychedelics":
        return "psychedelia";
      case "degen":
      case "item":
      case "headline":
        return "degen";
      default:
        return null;
    }
  }
  switch (first) {
    case "ai":
    case "crypto":
    case "memecoins":
    case "nft":
    case "desci":
    case "film":
    case "gaming":
    case "awesome-news":
    case "a-rich-mans-news":
    case "brutal-news":
      return first;
    case "podcasts":
    case "depin":
      return "podcasts";
    case "ai-hollywood":
      return "travel-destinations";
    case "longevity":
      return "health-and-fitness";
    default:
      return null;
  }
}

function commentMatchesPoolScope(comment, topicType, topicKey) {
  if (!topicType || !topicKey) return true;
  if (topicType === "topic") {
    return comment.targetHash === topicKey || comment.target?.id === topicKey;
  }
  if (topicType === "domain") {
    const apex = stripWww(String(topicKey).toLowerCase());
    if (comment.target?.type === "domain") {
      return hostMatchesDomain(String(comment.target.id || "").trim().toLowerCase(), apex);
    }
    if (comment.target?.type === "url") {
      const parsed = parseHttpUrlHostAndPath(comment.target.id);
      if (!parsed || !hostMatchesDomain(parsed.host, apex)) return false;
      const normHost = stripWww(parsed.host);
      if (
        (apex === "topnews.network" || apex === "toptop.network") &&
        (normHost === "topnews.network" || normHost === "toptop.network") &&
        resolveTopNewsBoardSlugFromPath(parsed.path) !== null
      ) {
        return false;
      }
      return true;
    }
    return false;
  }
  if (topicType === "board") {
    if (!String(topicKey).startsWith("topnews:")) return false;
    const expectedSlug = String(topicKey).slice("topnews:".length);
    if (comment.target?.type !== "url") return false;
    const parsed = parseHttpUrlHostAndPath(comment.target.id);
    if (!parsed || parsed.hasNonDefaultPort) return false;
    const apex = stripWww(parsed.host);
    return (
      (apex === "topnews.network" || apex === "toptop.network") &&
      resolveTopNewsBoardSlugFromPath(parsed.path) === expectedSlug
    );
  }
  return false;
}

function bytesToLeBigInt(bytes) {
  let out = 0n;
  for (let i = bytes.length - 1; i >= 0; i--) {
    out = (out << 8n) | BigInt(bytes[i]);
  }
  return out;
}

function isCanonicalEd25519PointBytes(bytes) {
  if (!bytes || bytes.length !== 32) return false;
  const copy = Uint8Array.from(bytes);
  const signBit = (copy[31] & 0x80) !== 0;
  copy[31] &= 0x7f;
  const y = bytesToLeBigInt(copy);
  if (y >= ED25519_P) return false;
  if (signBit && (y === 1n || y === ED25519_P - 1n)) return false;
  return true;
}

function isLowOrderEd25519Point(bytes) {
  if (!bytes || bytes.length !== 32) return true;
  return ED25519_EIGHT_TORSION_HEX.has(Buffer.from(bytes).toString("hex"));
}

function assertSingleLine(name, value) {
  if (typeof value !== "string" || SINGLE_LINE_CTRL_RE.test(value)) {
    throw new Error(`Invalid control character in signed field: ${name}`);
  }
}

function timingSafeHexEqual(aHex, bHex) {
  if (typeof aHex !== "string" || typeof bHex !== "string") return false;
  if (!HEX_64_RE.test(aHex) || !HEX_64_RE.test(bHex)) return false;
  const a = Buffer.from(aHex, "hex");
  const b = Buffer.from(bHex, "hex");
  return a.length === 32 && b.length === 32 && timingSafeEqual(a, b);
}

/**
 * Strict Ed25519 verification matching RFC 8032 / ed25519-dalek `verify_strict`:
 * - Rejects malleable scalars `S >= L`
 * - Rejects non-canonical point encodings (`y >= p` or negative zero)
 * - Rejects all 8 small-order torsion points for both pubkey `A` and `R`
 */
function verifyEd25519(messageStr, signatureB58, pubkeyB58) {
  try {
    if (
      typeof signatureB58 !== "string" ||
      typeof pubkeyB58 !== "string" ||
      signatureB58.length === 0 ||
      signatureB58.length > 128 ||
      pubkeyB58.length === 0 ||
      pubkeyB58.length > 128
    ) {
      return false;
    }
    const sig = bs58.decode(signatureB58);
    const pub = bs58.decode(pubkeyB58);
    if (sig.length !== 64 || pub.length !== 32) return false;
    if (!isCanonicalEd25519PointBytes(pub) || isLowOrderEd25519Point(pub)) {
      return false;
    }
    const rBytes = sig.subarray(0, 32);
    const sBytes = sig.subarray(32, 64);
    if (!isCanonicalEd25519PointBytes(rBytes) || isLowOrderEd25519Point(rBytes)) {
      return false;
    }
    if (bytesToLeBigInt(sBytes) >= ED25519_L) return false;
    const keyObj = createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(pub)]),
      format: "der",
      type: "spki",
    });
    return ed25519Verify(null, Buffer.from(messageStr, "utf8"), keyObj, Buffer.from(sig));
  } catch {
    return false;
  }
}

function buildCommentSigMsg(comment) {
  assertSingleLine("schema", comment.schema);
  assertSingleLine("author", comment.author);
  assertSingleLine("target_hash", comment.target_hash);
  assertSingleLine("parent", comment.parent ?? "");
  assertSingleLine("created_at", comment.created_at);
  assertSingleLine("nonce", comment.nonce);
  assertSingleLine("client", comment.client);
  return [
    COMMENT_SIGNATURE_DOMAIN,
    comment.schema,
    comment.author,
    comment.target_hash,
    comment.parent ?? "",
    sha256Hex(comment.body),
    comment.created_at,
    comment.nonce,
    comment.client,
  ].join("\n");
}

function buildVoteSigMsg(vote) {
  assertSingleLine("schema", vote.schema);
  assertSingleLine("voter", vote.voter);
  assertSingleLine("comment_id", vote.comment_id);
  assertSingleLine("comment_cid_hash", vote.comment_cid_hash);
  assertSingleLine("created_at", vote.created_at);
  assertSingleLine("nonce", vote.nonce);
  assertSingleLine("client", vote.client);
  return [
    VOTE_SIGNATURE_DOMAIN,
    vote.schema,
    vote.voter,
    vote.comment_id,
    vote.comment_cid_hash,
    String(vote.value),
    vote.created_at,
    vote.nonce,
    vote.client,
  ].join("\n");
}

function buildDeleteSigMsg(del) {
  assertSingleLine("schema", del.schema);
  assertSingleLine("author", del.author);
  assertSingleLine("comment_id", del.comment_id);
  assertSingleLine("comment_cid_hash", del.comment_cid_hash);
  assertSingleLine("created_at", del.created_at);
  assertSingleLine("nonce", del.nonce);
  assertSingleLine("client", del.client);
  return [
    DELETE_SIGNATURE_DOMAIN,
    del.schema,
    del.author,
    del.comment_id,
    del.comment_cid_hash,
    del.created_at,
    del.nonce,
    del.client,
  ].join("\n");
}

function buildModerationSigMsg(mod) {
  assertSingleLine("schema", mod.schema);
  assertSingleLine("moderator", mod.moderator);
  assertSingleLine("comment_id", mod.comment_id);
  assertSingleLine("action", mod.action);
  assertSingleLine("note_hash", mod.note_hash);
  assertSingleLine("created_at", mod.created_at);
  assertSingleLine("nonce", mod.nonce);
  assertSingleLine("client", mod.client);
  return [
    MODERATION_SIGNATURE_DOMAIN,
    mod.schema,
    mod.moderator,
    mod.comment_id,
    mod.action,
    mod.note_hash,
    mod.created_at,
    mod.nonce,
    mod.client,
  ].join("\n");
}

function verifyCommentSignature(comment) {
  if (!comment || comment.protocol !== "comment-protocol" || comment.schema !== "comment.v1") {
    return false;
  }
  if (!parseStrictRfc3339Utc(comment.created_at)) {
    return false;
  }
  try {
    return verifyEd25519(buildCommentSigMsg(comment), comment.signature, comment.author);
  } catch {
    return false;
  }
}

function verifyActionSignature(action) {
  if (!action || typeof action !== "object" || action.protocol !== "comment-protocol") return false;
  if (!parseStrictRfc3339Utc(action.created_at)) return false;
  try {
    if (action.schema === "vote.v1") {
      if (action.value !== 1 && action.value !== -1 && action.value !== 0) return false;
      return verifyEd25519(buildVoteSigMsg(action), action.signature, action.voter);
    }
    if (action.schema === "delete.v1") {
      return verifyEd25519(buildDeleteSigMsg(action), action.signature, action.author);
    }
    if (action.schema === "moderation.v1") {
      if (action.action !== "hide" && action.action !== "unhide" && action.action !== "warn") {
        return false;
      }
      return verifyEd25519(buildModerationSigMsg(action), action.signature, action.moderator);
    }
  } catch {
    return false;
  }
  return false;
}

async function readResponseTextWithLimit(res, maxBytes) {
  const contentLengthHeader = res.headers?.get?.("content-length") ?? null;
  if (contentLengthHeader !== null) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`Response exceeded max size of ${maxBytes} bytes`);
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
            throw new Error(`Response exceeded max size of ${maxBytes} bytes`);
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
    throw new Error(`Response exceeded max size of ${maxBytes} bytes`);
  }
  return text;
}

async function solanaRpc(rpcUrl, method, params) {
  const res = await fetch(rpcUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    redirect: "error",
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`Solana RPC HTTP ${res.status}`);
  }
  const text = await readResponseTextWithLimit(res, MAX_RPC_RESPONSE_BYTES);
  const data = JSON.parse(text);
  if (data.error) throw new Error(`Solana RPC error: ${JSON.stringify(data.error)}`);
  return data.result;
}

function extractProtocolMemosFromTx(tx) {
  const memos = [];
  const instructions = tx?.transaction?.message?.instructions ?? [];
  for (const ix of instructions) {
    if (ix?.programId === SOLANA_MEMO_PROGRAM_ID || ix?.program === "spl-memo") {
      const raw = typeof ix.parsed === "string" ? ix.parsed : null;
      if (!raw) continue;
      try {
        const parsed = JSON.parse(raw);
        if (parsed && parsed.p === "comment-protocol" && parsed.m) {
          memos.push(parsed);
        }
      } catch {
        /* ignore non-JSON memos */
      }
    }
  }
  return memos;
}

async function fetchIpfsJson(cid, customFetcher, maxBytes = MAX_IPFS_RESPONSE_BYTES) {
  if (customFetcher) return customFetcher(cid);
  if (isSyntheticCid(cid) || !VALID_GATEWAY_CID_RE.test(cid)) {
    throw new Error(`CID ${cid} is synthetic or invalid for public IPFS gateways`);
  }
  let lastErr = "no gateways succeeded";
  for (const urlFor of IPFS_GATEWAYS) {
    try {
      const res = await fetch(urlFor(cid), {
        headers: { Accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        lastErr = `HTTP ${res.status} from ${urlFor(cid)}`;
        continue;
      }
      const text = await readResponseTextWithLimit(res, maxBytes);
      return JSON.parse(text);
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err);
    }
  }
  throw new Error(`Failed to fetch IPFS CID ${cid}: ${lastErr}`);
}

async function verifyCommentManifest(manifest, expectedRootHex, fetchJson, opts = {}) {
  if (!manifest || !Array.isArray(manifest.leaves) || manifest.leaves.length === 0) {
    throw new Error("Manifest has no leaves");
  }
  const appId = manifest.appId;
  const leafBuffers = [];
  for (let i = 0; i < manifest.leaves.length; i++) {
    const leaf = manifest.leaves[i];
    const computedLeaf = leafHashForComment({
      id: leaf.commentId,
      appId,
      targetHash: leaf.targetHash,
      cidHash: leaf.cidHash,
      author: leaf.author,
    });
    const computedHex = computedLeaf.toString("hex");
    if (leaf.leafHash && leaf.leafHash !== computedHex) {
      throw new Error(`Leaf #${i} hash mismatch: manifest=${leaf.leafHash} computed=${computedHex}`);
    }
    leafBuffers.push(computedLeaf);
  }

  const rootHex = buildMerkleRoot(leafBuffers).toString("hex");
  if (manifest.merkleRoot && manifest.merkleRoot !== rootHex) {
    throw new Error(`Manifest Merkle root mismatch: manifest=${manifest.merkleRoot} computed=${rootHex}`);
  }
  if (expectedRootHex && !timingSafeHexEqual(rootHex, expectedRootHex)) {
    throw new Error(`On-chain Merkle root mismatch: expected=${expectedRootHex} computed=${rootHex}`);
  }

  const verifiedComments = [];
  const missingCids = [];
  for (const leaf of manifest.leaves) {
    if (!leaf.cid) {
      if (opts.requireCids) {
        throw new Error(`Manifest leaf ${leaf.commentId} missing required IPFS cid`);
      }
      missingCids.push(leaf.commentId);
      continue;
    }
    const computedCidHash = sha256Hex(leaf.cid);
    if (computedCidHash !== leaf.cidHash) {
      throw new Error(`CID hash mismatch for comment ${leaf.commentId}`);
    }
    const hasInlineComment =
      leaf.comment !== null &&
      typeof leaf.comment === "object" &&
      !Array.isArray(leaf.comment);
    let commentObj;
    if (hasInlineComment) {
      // H-1: Verify inline `leaf.comment` directly (zero per-comment IPFS fetches for `cpv1_` leaves).
      commentObj = leaf.comment;
    } else {
      if (isLocalCommentCid(leaf.cid)) {
        throw new Error(
          `Local comment CID ${leaf.cid} requires inline leaf.comment in manifest (${leaf.commentId})`,
        );
      }
      commentObj = await fetchJson(leaf.cid);
    }
    if (!verifyCommentSignature(commentObj)) {
      throw new Error(`Invalid Ed25519 signature on comment ${leaf.commentId}`);
    }
    if (commentObj.author !== leaf.author || commentObj.target_hash !== leaf.targetHash) {
      throw new Error(`Author or targetHash mismatch on ${leaf.commentId}`);
    }
    const computedCommentId = sha256Hex(canonicalJson(commentObj));
    if (CONTENT_ADDRESSED_COMMENT_ID_RE.test(leaf.commentId) && computedCommentId !== leaf.commentId) {
      throw new Error(
        `Content-addressed commentId mismatch on ${leaf.commentId} (computed=${computedCommentId})`,
      );
    }
    if (isLocalCommentCid(leaf.cid) && leaf.cid !== `cpv1_${computedCommentId}`) {
      throw new Error(
        `Local cpv1_ CID hash mismatch on ${leaf.commentId} (cid=${leaf.cid}, computed=cpv1_${computedCommentId})`,
      );
    }
    verifiedComments.push({
      commentId: leaf.commentId,
      cid: leaf.cid,
      cidHash: leaf.cidHash,
      author: commentObj.author,
      target: commentObj.target,
      targetHash: commentObj.target_hash,
      parent: commentObj.parent,
      created_at: commentObj.created_at,
      body: commentObj.body,
    });
  }

  return {
    kind: "comments",
    appId,
    merkleRoot: rootHex,
    leafCount: manifest.leaves.length,
    verifiedCount: verifiedComments.length,
    missingCidCount: missingCids.length,
    comments: verifiedComments,
  };
}

async function verifyActionBundle(bundle, expectedRootHex) {
  if (!bundle || !Array.isArray(bundle.leaves) || bundle.leaves.length === 0) {
    throw new Error("Action bundle has no leaves");
  }
  const leafBuffers = [];
  const verifiedActions = [];
  for (let i = 0; i < bundle.leaves.length; i++) {
    const entry = bundle.leaves[i];
    const action = entry.action;
    if (!verifyActionSignature(action)) {
      throw new Error(`Invalid Ed25519 signature on action leaf #${i} (${action?.schema})`);
    }
    const computedLeaf = leafHashForAction(action);
    const computedHex = computedLeaf.toString("hex");
    if (entry.leafHash && entry.leafHash !== computedHex) {
      throw new Error(`Action leaf #${i} hash mismatch: bundle=${entry.leafHash} computed=${computedHex}`);
    }
    leafBuffers.push(computedLeaf);
    verifiedActions.push(action);
  }

  const rootHex = buildMerkleRoot(leafBuffers).toString("hex");
  if (bundle.merkleRoot && bundle.merkleRoot !== rootHex) {
    throw new Error(`Action bundle Merkle root mismatch: bundle=${bundle.merkleRoot} computed=${rootHex}`);
  }
  if (expectedRootHex && !timingSafeHexEqual(rootHex, expectedRootHex)) {
    throw new Error(`On-chain action root mismatch: expected=${expectedRootHex} computed=${rootHex}`);
  }

  return {
    kind: "actions",
    appId: bundle.appId,
    merkleRoot: rootHex,
    actionCount: verifiedActions.length,
    actions: verifiedActions,
  };
}

/**
 * Deterministic Top-30 tally matching `getTopCommentersForPool` + Option 2A Rust ZK guest:
 * - Enforces exact `08:00 UTC` PST epoch window `[YYYY-MM-DDT08:00:00Z, nextDayT08:00:00Z)`
 * - Enforces pool-scope filtering (`domain`, `board`, `topic`)
 * - Each non-deleted comment starts at score 1
 * - Signed votes deduplicated by `unique(voter, comment_id)` using strict RFC-3339 ordering
 * - Self-votes (`voter === comment.author`) and tombstoned comments are excluded
 * - Ranked by `(score DESC, commentCount DESC, wallet ASC)` (ASCII code-point order)
 */
function computeDeterministicTopN(comments, actions, topN = 30, opts = {}) {
  const window = opts.epochDate ? epochWindowBounds(opts.epochDate) : null;
  const commentById = new Map();
  for (const c of comments) {
    const cTs = parseStrictRfc3339Utc(c.created_at);
    if (!cTs) continue;
    if (window) {
      if (compareParsedUtc(cTs, window.start) < 0 || compareParsedUtc(cTs, window.end) >= 0) {
        continue;
      }
    }
    if (opts.topicType && opts.topicKey) {
      if (!commentMatchesPoolScope(c, opts.topicType, opts.topicKey)) {
        continue;
      }
    }
    if (!commentById.has(c.commentId)) {
      commentById.set(c.commentId, c);
    }
  }

  const deletedIds = new Set();
  const latestVoteByKey = new Map(); // key -> { parsedTs, act }

  for (const act of actions) {
    const actTs = parseStrictRfc3339Utc(act.created_at);
    if (!actTs) continue;
    if (window && compareParsedUtc(actTs, window.end) >= 0) {
      continue;
    }
    if (act.schema === "delete.v1") {
      const target = commentById.get(act.comment_id);
      if (target && target.author === act.author && target.cidHash === act.comment_cid_hash) {
        deletedIds.add(act.comment_id);
      }
    } else if (act.schema === "vote.v1") {
      if (act.value !== 1 && act.value !== -1 && act.value !== 0) continue;
      const target = commentById.get(act.comment_id);
      if (!target) continue;
      if (target.cidHash !== act.comment_cid_hash) continue;
      if (act.voter === target.author) continue;
      const key = `${act.voter}:${act.comment_id}`;
      const prevEntry = latestVoteByKey.get(key);
      let beatsPrev = !prevEntry;
      if (prevEntry) {
        const tsCmp = compareParsedUtc(actTs, prevEntry.parsedTs);
        if (tsCmp !== 0) {
          beatsPrev = tsCmp > 0;
        } else {
          const actNonce = act.nonce ?? "";
          const prevNonce = prevEntry.act.nonce ?? "";
          if (actNonce !== prevNonce) {
            beatsPrev = actNonce > prevNonce;
          } else if (act.value !== prevEntry.act.value) {
            beatsPrev = act.value > prevEntry.act.value;
          } else {
            beatsPrev = (act.signature ?? "") > (prevEntry.act.signature ?? "");
          }
        }
      }
      if (beatsPrev) {
        latestVoteByKey.set(key, { parsedTs: actTs, act });
      }
    }
  }

  const scoreByComment = new Map();
  for (const c of commentById.values()) {
    if (!deletedIds.has(c.commentId)) scoreByComment.set(c.commentId, 1);
  }
  for (const { act: vote } of latestVoteByKey.values()) {
    if (!scoreByComment.has(vote.comment_id)) continue;
    scoreByComment.set(vote.comment_id, scoreByComment.get(vote.comment_id) + vote.value);
  }

  const byAuthor = new Map();
  for (const c of commentById.values()) {
    const sc = scoreByComment.get(c.commentId);
    if (sc === undefined || sc <= 0) continue;
    const cur = byAuthor.get(c.author) ?? { wallet: c.author, score: 0, commentCount: 0 };
    cur.score += sc;
    cur.commentCount += 1;
    byAuthor.set(c.author, cur);
  }

  return [...byAuthor.values()]
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (b.commentCount !== a.commentCount) return b.commentCount - a.commentCount;
      return a.wallet < b.wallet ? -1 : a.wallet > b.wallet ? 1 : 0;
    })
    .slice(0, topN)
    .map((entry, idx) => ({ rank: idx + 1, ...entry }));
}

async function verifyTallyReceipt(receipt, expectedVoteRoot, fetchJson) {
  if (!receipt || receipt.schema !== "comment-protocol-tally-receipt.v1") {
    throw new Error("Invalid tally receipt schema");
  }
  if (receipt.epochDate) {
    epochWindowBounds(receipt.epochDate);
  }
  const commentBatches = Array.isArray(receipt.commentBatches) ? receipt.commentBatches : [];
  const actionBatches = Array.isArray(receipt.actionBatches) ? receipt.actionBatches : [];

  const rootInputs = [
    ...commentBatches.map((b) => `c:${b.appId}:${b.merkleRoot}`),
    ...actionBatches.map((b) => `a:${b.appId}:${b.merkleRoot}`),
  ].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const computedDailyVoteRoot =
    rootInputs.length > 0
      ? buildMerkleRoot(
          rootInputs.map((entry) => Buffer.from(sha256Hex(`daily-root-leaf:${entry}`), "hex")),
        ).toString("hex")
      : sha256Hex(`empty-epoch:${receipt.epochDate}:${receipt.topicType}:${receipt.topicKey}`);

  // Compare computed batch root against `batchDailyRoot ?? dailyVoteRoot` so ZK-proven tally
  // receipts (where `dailyVoteRoot` is the guest-proven root and `batchDailyRoot` commits the
  // batch Merkle roots) verify cleanly.
  const expectedBatchRoot = receipt.batchDailyRoot ?? receipt.dailyVoteRoot;
  if (expectedBatchRoot && !timingSafeHexEqual(computedDailyVoteRoot, expectedBatchRoot)) {
    throw new Error(
      `batchDailyRoot mismatch: receipt=${expectedBatchRoot} computed=${computedDailyVoteRoot}`,
    );
  }
  const claimedDailyRoot = receipt.dailyVoteRoot ?? computedDailyVoteRoot;
  if (
    receipt.zkProof?.dailyVoteRoot &&
    !timingSafeHexEqual(claimedDailyRoot, receipt.zkProof.dailyVoteRoot)
  ) {
    throw new Error(
      `zkProof.dailyVoteRoot mismatch: receipt=${claimedDailyRoot} zkProof=${receipt.zkProof.dailyVoteRoot}`,
    );
  }
  if (expectedVoteRoot && !timingSafeHexEqual(claimedDailyRoot, expectedVoteRoot)) {
    throw new Error(
      `On-chain dailyVoteRoot mismatch: expected=${expectedVoteRoot} receipt=${claimedDailyRoot}`,
    );
  }

  if (receipt.poolHash) {
    const v1PoolHash = sha256Hex(`comment-protocol:pool:v1:${receipt.topicType}:${receipt.topicKey}`);
    const legacyPoolHash = sha256Hex(`${receipt.topicType}:${receipt.topicKey}`);
    if (
      !timingSafeHexEqual(receipt.poolHash, v1PoolHash) &&
      !timingSafeHexEqual(receipt.poolHash, legacyPoolHash)
    ) {
      throw new Error(
        `poolHash mismatch: receipt=${receipt.poolHash} expected=${v1PoolHash} (or legacy ${legacyPoolHash})`,
      );
    }
  }

  const allComments = [];
  for (const cb of commentBatches) {
    const manifest = await fetchJson(cb.manifestCid);
    const verified = await verifyCommentManifest(manifest, cb.merkleRoot, fetchJson, {
      requireCids: true,
    });
    allComments.push(...verified.comments);
  }
  const allActions = [];
  for (const ab of actionBatches) {
    const bundle = await fetchJson(ab.bundleCid);
    const verified = await verifyActionBundle(bundle, ab.merkleRoot);
    allActions.push(...verified.actions);
  }

  const recomputedTop30 = computeDeterministicTopN(allComments, allActions, 30, {
    epochDate: receipt.epochDate,
    topicType: receipt.topicType,
    topicKey: receipt.topicKey,
  });
  const claimedTop30 = Array.isArray(receipt.top30) ? receipt.top30 : [];
  if (recomputedTop30.length !== claimedTop30.length) {
    throw new Error(
      `Top-30 count mismatch: claimed=${claimedTop30.length} recomputed=${recomputedTop30.length}`,
    );
  }
  for (let i = 0; i < recomputedTop30.length; i++) {
    const exp = recomputedTop30[i];
    const got = claimedTop30[i];
    if (got.wallet !== exp.wallet || got.score !== exp.score || got.rank !== exp.rank) {
      throw new Error(
        `Top-30 rank #${i + 1} mismatch: claimed=${JSON.stringify(got)} recomputed=${JSON.stringify(exp)}`,
      );
    }
  }

  return {
    kind: "tally",
    epochDate: receipt.epochDate,
    dailyVoteRoot: claimedDailyRoot,
    batchDailyRoot: computedDailyVoteRoot,
    verifiedComments: allComments.length,
    verifiedActions: allActions.length,
    top30: recomputedTop30,
  };
}

function assert(cond, msg) {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}

function leBigIntTo32Bytes(n) {
  const out = Buffer.alloc(32);
  let cur = n;
  for (let i = 0; i < 32; i++) {
    out[i] = Number(cur & 0xffn);
    cur >>= 8n;
  }
  return out;
}

async function runSelfTest() {
  const store = new Map();
  const appId = "commentprotocol";
  const authors = [nacl.sign.keyPair(), nacl.sign.keyPair(), nacl.sign.keyPair()];
  const outOfScopeAuthor = nacl.sign.keyPair();
  const voters = [nacl.sign.keyPair(), nacl.sign.keyPair()];

  // Base timestamp strictly inside the 2026-12-14 08:00 UTC .. 2026-12-15 08:00 UTC epoch window
  const epochBaseMs = Date.UTC(2026, 11, 14, 8, 13, 20);

  const commentLeaves = [];
  const commentLeafBufs = [];
  const commentRecords = [];

  const addSignedComment = (kp, { targetUrl, createdAtIso, body, nonce, cidSuffix, commentId }) => {
    const author = bs58.encode(kp.publicKey);
    const target_hash = sha256Hex(`url:${targetUrl}`);
    const unsigned = {
      protocol: "comment-protocol",
      schema: "comment.v1",
      author,
      target: { type: "url", id: targetUrl },
      target_hash,
      parent: null,
      body,
      body_format: "plain_text",
      created_at: createdAtIso,
      nonce,
      client: "verify-self-test",
    };
    const sig = bs58.encode(
      nacl.sign.detached(new TextEncoder().encode(buildCommentSigMsg(unsigned)), kp.secretKey),
    );
    const signed = { ...unsigned, signature: sig };
    const cid = `QmTestComment${cidSuffix.padStart(33, "A")}`;
    const cidHash = sha256Hex(cid);
    store.set(cid, signed);

    const leafBuf = leafHashForComment({
      id: commentId,
      appId,
      targetHash: target_hash,
      cidHash,
      author,
    });
    const leafIndex = commentLeaves.length;
    commentLeafBufs.push(leafBuf);
    commentLeaves.push({
      leafIndex,
      leafHash: leafBuf.toString("hex"),
      commentId,
      cid,
      ipfsUri: `ipfs://${cid}`,
      cidHash,
      targetHash: target_hash,
      targetType: "url",
      parentId: null,
      author,
      createdAt: unsigned.created_at,
    });
    commentRecords.push({ commentId, cid, cidHash, author, kp, signed });
  };

  for (let i = 0; i < 3; i++) {
    addSignedComment(authors[i], {
      targetUrl: "https://example.com/article",
      createdAtIso: new Date(epochBaseMs + i * 1000).toISOString(),
      body: `Option 3 verifiable comment #${i + 1}`,
      nonce: `c-nonce-${i + 1}`,
      cidSuffix: String(i + 1),
      commentId: `cmt_${i + 1}`,
    });
  }
  // Out-of-epoch comment (before 08:00 UTC cutoff) — MUST be excluded from 2026-12-14 tally
  addSignedComment(outOfScopeAuthor, {
    targetUrl: "https://example.com/article",
    createdAtIso: "2026-12-14T07:59:59.999Z",
    body: "Before 08:00 UTC cutoff",
    nonce: "c-nonce-early",
    cidSuffix: "4",
    commentId: "cmt_early",
  });
  // Out-of-scope domain comment (other.com) — MUST be excluded from domain:example.com tally
  addSignedComment(outOfScopeAuthor, {
    targetUrl: "https://other.com/article",
    createdAtIso: new Date(epochBaseMs + 4000).toISOString(),
    body: "Unrelated domain comment",
    nonce: "c-nonce-other-domain",
    cidSuffix: "5",
    commentId: "cmt_other_domain",
  });

  const commentRoot = buildMerkleRoot(commentLeafBufs).toString("hex");
  const commentManifestCid = `QmTestManifest${"B".repeat(32)}`;
  const commentManifest = {
    version: 1,
    schema: "comment-protocol-batch-manifest.v1",
    anchor: "solana-memo-v2",
    appId,
    onChainBatchId: "1001",
    merkleRoot: commentRoot,
    leafCount: commentLeaves.length,
    leaves: commentLeaves,
  };
  store.set(commentManifestCid, commentManifest);

  // Build signed actions:
  // - 2 voters upvote comment #2 (cmt_2 -> score 3)
  // - Duplicate upvote from voter 0 on cmt_2 (must deduplicate -> still score 3!)
  // - Self-vote attempt from author 0 on cmt_1 (must be ignored -> score stays 1!)
  // - Author 2 deletes cmt_3 with delete.v1 (must be excluded from Top 30!)
  // - Late vote at next-day 08:00:00.000Z (at/after windowEnd -> must be excluded!)
  const signVote = (voterKp, targetRec, value, tsIso, nonce) => {
    const unsigned = {
      protocol: "comment-protocol",
      schema: "vote.v1",
      voter: bs58.encode(voterKp.publicKey),
      comment_id: targetRec.commentId,
      comment_cid_hash: targetRec.cidHash,
      value,
      created_at: tsIso,
      nonce,
      client: "verify-self-test",
    };
    const sig = bs58.encode(
      nacl.sign.detached(new TextEncoder().encode(buildVoteSigMsg(unsigned)), voterKp.secretKey),
    );
    return { ...unsigned, signature: sig };
  };

  const signDelete = (rec, tsIso, nonce) => {
    const unsigned = {
      protocol: "comment-protocol",
      schema: "delete.v1",
      author: rec.author,
      comment_id: rec.commentId,
      comment_cid_hash: rec.cidHash,
      created_at: tsIso,
      nonce,
      client: "verify-self-test",
    };
    const sig = bs58.encode(
      nacl.sign.detached(new TextEncoder().encode(buildDeleteSigMsg(unsigned)), rec.kp.secretKey),
    );
    return { ...unsigned, signature: sig };
  };

  const actions = [
    signVote(voters[0], commentRecords[1], 1, new Date(epochBaseMs + 10_000).toISOString(), "v1"),
    signVote(voters[0], commentRecords[1], 1, new Date(epochBaseMs + 20_000).toISOString(), "v1-dup"),
    signVote(voters[1], commentRecords[1], 1, new Date(epochBaseMs + 30_000).toISOString(), "v2"),
    signVote(commentRecords[0].kp, commentRecords[0], 1, new Date(epochBaseMs + 40_000).toISOString(), "v-self"),
    signDelete(commentRecords[2], new Date(epochBaseMs + 50_000).toISOString(), "del-3"),
    signVote(voters[0], commentRecords[0], 1, "2026-12-15T08:00:00.000Z", "v-late-cutoff"),
  ];

  const actionLeafBufs = actions.map(leafHashForAction);
  const actionRoot = buildMerkleRoot(actionLeafBufs).toString("hex");
  const actionBundleCid = `QmTestActions${"C".repeat(33)}`;
  const actionBundle = {
    version: 1,
    schema: "comment-protocol-action-batch.v1",
    anchor: "solana-memo-v2",
    appId,
    onChainBatchId: "2002",
    merkleRoot: actionRoot,
    actionCount: actions.length,
    leaves: actions.map((action, leafIndex) => ({
      leafIndex,
      leafHash: actionLeafBufs[leafIndex].toString("hex"),
      kind: action.schema === "delete.v1" ? "delete" : "vote",
      action,
    })),
  };
  store.set(actionBundleCid, actionBundle);

  // Build Daily Tally Receipt
  const rootInputs = [
    `c:${appId}:${commentRoot}`,
    `a:${appId}:${actionRoot}`,
  ].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const dailyVoteRoot = buildMerkleRoot(
    rootInputs.map((e) => Buffer.from(sha256Hex(`daily-root-leaf:${e}`), "hex")),
  ).toString("hex");

  const receipt = {
    version: 1,
    schema: "comment-protocol-tally-receipt.v1",
    anchor: "solana-memo-v2",
    epochDate: "2026-12-14",
    topicType: "domain",
    topicKey: "example.com",
    poolHash: sha256Hex("comment-protocol:pool:v1:domain:example.com"),
    dailyVoteRoot,
    commentBatches: [{ appId, merkleRoot: commentRoot, manifestCid: commentManifestCid }],
    actionBatches: [{ appId, merkleRoot: actionRoot, bundleCid: actionBundleCid }],
    top30: [
      { rank: 1, wallet: commentRecords[1].author, score: 3, commentCount: 1 },
      { rank: 2, wallet: commentRecords[0].author, score: 1, commentCount: 1 },
    ],
  };

  const fetchMock = async (cid) => store.get(cid);
  const tallyResult = await verifyTallyReceipt(receipt, dailyVoteRoot, fetchMock);
  assert(tallyResult.verifiedComments === 5, "expected 5 verified batch comments");
  assert(tallyResult.verifiedActions === 6, "expected 6 verified signed actions");
  assert(
    tallyResult.top30.length === 2,
    "deleted, pre-08:00 UTC, and out-of-scope domain comments must be excluded",
  );
  assert(tallyResult.top30[0].score === 3, "duplicate vote must deduplicate to score 3");
  assert(
    tallyResult.top30[1].score === 1,
    "self-vote and post-08:00 UTC late vote must be rejected so score stays 1",
  );

  // ZK-proven tally receipt (`batchDailyRoot` commits batches; `dailyVoteRoot` is guest-proven root)
  const zkProvenRoot = sha256Hex("zk-guest-proven-daily-vote-root-2026-12-14");
  const zkReceipt = {
    ...receipt,
    dailyVoteRoot: zkProvenRoot,
    batchDailyRoot: dailyVoteRoot,
    zkProof: {
      system: "risc0",
      dailyVoteRoot: zkProvenRoot,
    },
  };
  const zkResult = await verifyTallyReceipt(zkReceipt, zkProvenRoot, fetchMock);
  assert(
    zkResult.dailyVoteRoot === zkProvenRoot && zkResult.batchDailyRoot === dailyVoteRoot,
    "ZK-proven tally receipt with distinct batchDailyRoot and dailyVoteRoot must verify cleanly",
  );

  // Strict Ed25519 checks: reject malleable S >= L and low-order 8-torsion points
  const validComment = commentRecords[0].signed;
  const validSigBytes = Buffer.from(bs58.decode(validComment.signature));
  const rPart = validSigBytes.subarray(0, 32);
  const sPart = validSigBytes.subarray(32, 64);
  const malleableS = bytesToLeBigInt(sPart) + ED25519_L;
  const malleableSig = bs58.encode(Buffer.concat([rPart, leBigIntTo32Bytes(malleableS)]));
  const malleableRejected = !verifyEd25519(
    buildCommentSigMsg(validComment),
    malleableSig,
    validComment.author,
  );
  assert(malleableRejected, "malleable Ed25519 signature (S >= L) must be rejected");

  const lowOrderPointB58 = bs58.encode(
    Buffer.from("0100000000000000000000000000000000000000000000000000000000000000", "hex"),
  );
  const lowOrderSigB58 = bs58.encode(
    Buffer.concat([
      Buffer.from("0100000000000000000000000000000000000000000000000000000000000000", "hex"),
      Buffer.alloc(32, 0),
    ]),
  );
  const lowOrderRejected = !verifyEd25519("hello", lowOrderSigB58, lowOrderPointB58);
  assert(lowOrderRejected, "low-order 8-torsion Ed25519 key/R must be rejected");

  // Strict RFC-3339 timestamp validation checks
  assert(
    parseStrictRfc3339Utc("2026-12-14T08:00:00Z") !== null &&
      parseStrictRfc3339Utc("2026-12-14T08:00:00.123456789Z") !== null &&
      parseStrictRfc3339Utc("2026-12-14") === null &&
      parseStrictRfc3339Utc("2026-12-14T08:00:00+00:00") === null &&
      parseStrictRfc3339Utc("2026-02-30T08:00:00Z") === null,
    "strict RFC-3339 UTC timestamp validation failed",
  );

  // Bounded IPFS response byte cap check
  let oversizedRejected = false;
  try {
    const fakeRes = new Response("x".repeat(256), { status: 200 });
    await readResponseTextWithLimit(fakeRes, 64);
  } catch {
    oversizedRejected = true;
  }
  assert(oversizedRejected, "oversized IPFS response must be rejected");

  // Inline `cpv1_` leaf manifest verification (zero per-comment IPFS fetch calls, H-1)
  const inlineSigned = commentRecords[0].signed;
  const inlineCommentId = sha256Hex(canonicalJson(inlineSigned));
  const inlineCid = `cpv1_${inlineCommentId}`;
  const inlineCidHash = sha256Hex(inlineCid);
  const inlineLeafBuf = leafHashForComment({
    id: inlineCommentId,
    appId: "comment-protocol",
    targetHash: inlineSigned.target_hash,
    cidHash: inlineCidHash,
    author: inlineSigned.author,
  });
  const inlineManifestRoot = buildMerkleRoot([inlineLeafBuf]).toString("hex");
  const inlineManifest = {
    version: 1,
    schema: "comment-protocol-batch-manifest.v1",
    appId: "comment-protocol",
    merkleRoot: inlineManifestRoot,
    leafCount: 1,
    leaves: [
      {
        leafIndex: 0,
        leafHash: inlineLeafBuf.toString("hex"),
        commentId: inlineCommentId,
        cid: inlineCid,
        cidHash: inlineCidHash,
        targetHash: inlineSigned.target_hash,
        author: inlineSigned.author,
        comment: inlineSigned,
      },
    ],
  };
  const inlineResult = await verifyCommentManifest(
    inlineManifest,
    inlineManifestRoot,
    async (cid) => {
      throw new Error(`Unexpected fetchJson call for inline cpv1_ leaf: ${cid}`);
    },
  );
  assert(
    inlineResult.verifiedCount === 1 && inlineResult.comments[0].commentId === inlineCommentId,
    "inline cpv1_ leaf manifest must verify without calling fetchJson",
  );

  // Tamper checks:
  // 1) Altered comment body
  const tamperedStore = new Map(store);
  tamperedStore.set(commentRecords[0].cid, {
    ...store.get(commentRecords[0].cid),
    body: "TAMPERED",
  });
  let tamperedBodyRejected = false;
  try {
    await verifyTallyReceipt(receipt, dailyVoteRoot, async (cid) => tamperedStore.get(cid));
  } catch {
    tamperedBodyRejected = true;
  }
  assert(tamperedBodyRejected, "tampered comment body must fail");

  // 2) Fake Top-30 winner in tally receipt
  let fakeWinnerRejected = false;
  try {
    await verifyTallyReceipt(
      {
        ...receipt,
        top30: [
          { rank: 1, wallet: commentRecords[0].author, score: 99, commentCount: 1 },
          { rank: 2, wallet: commentRecords[1].author, score: 3, commentCount: 1 },
        ],
      },
      dailyVoteRoot,
      fetchMock,
    );
  } catch {
    fakeWinnerRejected = true;
  }
  assert(fakeWinnerRejected, "forged Top-30 leaderboard must fail");

  // 3) Forged vote signature inside action bundle
  const forgedStore = new Map(store);
  forgedStore.set(actionBundleCid, {
    ...actionBundle,
    leaves: actionBundle.leaves.map((l, idx) =>
      idx === 0 ? { ...l, action: { ...l.action, value: -1 } } : l,
    ),
  });
  let forgedVoteRejected = false;
  try {
    await verifyTallyReceipt(receipt, dailyVoteRoot, async (cid) => forgedStore.get(cid));
  } catch {
    forgedVoteRejected = true;
  }
  assert(forgedVoteRejected, "forged vote value must fail");

  console.log(
    JSON.stringify(
      {
        ok: true,
        selfTest: "passed",
        verifiedComments: tallyResult.verifiedComments,
        verifiedActions: tallyResult.verifiedActions,
        top30Count: tallyResult.top30.length,
        dailyVoteRoot,
        zkBatchDailyRootVerified: true,
        tamperChecks: {
          tamperedBodyRejected,
          fakeWinnerRejected,
          forgedVoteRejected,
          malleableRejected,
          lowOrderRejected,
          oversizedRejected,
        },
      },
      null,
      2,
    ),
  );
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--self-test") args.selfTest = true;
    else if (token === "--tx") args.tx = argv[++i];
    else if (token === "--wallet") args.wallet = argv[++i];
    else if (token === "--manifest") args.manifest = argv[++i];
    else if (token === "--actions") args.actions = argv[++i];
    else if (token === "--tally") args.tally = argv[++i];
    else if (token === "--expected-root") args.expectedRoot = argv[++i];
    else if (token === "--expected-vote-root") args.expectedVoteRoot = argv[++i];
    else if (token === "--rpc") args.rpc = argv[++i];
    else if (token === "--limit") args.limit = Number(argv[++i]);
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.selfTest) {
    await runSelfTest();
    return;
  }

  const rpcUrl =
    args.rpc || process.env.SOLANA_RPC_URL?.trim() || "https://api.mainnet-beta.solana.com";

  if (args.manifest) {
    const manifest = await fetchIpfsJson(args.manifest);
    const result = await verifyCommentManifest(manifest, args.expectedRoot, fetchIpfsJson);
    console.log(JSON.stringify({ ok: true, manifestCid: args.manifest, ...result }, null, 2));
    return;
  }
  if (args.actions) {
    const bundle = await fetchIpfsJson(args.actions);
    const result = await verifyActionBundle(bundle, args.expectedRoot);
    console.log(JSON.stringify({ ok: true, bundleCid: args.actions, ...result }, null, 2));
    return;
  }
  if (args.tally) {
    const receipt = await fetchIpfsJson(args.tally);
    const result = await verifyTallyReceipt(receipt, args.expectedVoteRoot, fetchIpfsJson);
    console.log(JSON.stringify({ ok: true, receiptCid: args.tally, ...result }, null, 2));
    return;
  }

  const txSigs = [];
  if (args.tx) {
    txSigs.push(args.tx);
  } else if (args.wallet) {
    const limit = Number.isFinite(args.limit) && args.limit > 0 ? Math.min(args.limit, 50) : 10;
    const sigs = await solanaRpc(rpcUrl, "getSignaturesForAddress", [args.wallet, { limit }]);
    for (const s of sigs ?? []) {
      if (!s.err && s.signature) txSigs.push(s.signature);
    }
  } else {
    console.error(
      "Usage:\n" +
        "  node scripts/verify-from-solana.mjs --self-test\n" +
        "  node scripts/verify-from-solana.mjs --tx <solanaTxSignature> [--rpc <url>]\n" +
        "  node scripts/verify-from-solana.mjs --wallet <committerWallet> [--limit 10] [--rpc <url>]\n" +
        "  node scripts/verify-from-solana.mjs --manifest <ipfsManifestCid> [--expected-root <hex>]\n" +
        "  node scripts/verify-from-solana.mjs --actions <ipfsActionBundleCid> [--expected-root <hex>]\n" +
        "  node scripts/verify-from-solana.mjs --tally <ipfsTallyReceiptCid> [--expected-vote-root <hex>]",
    );
    process.exit(1);
  }

  const verifiedBatches = [];
  for (const sig of txSigs) {
    const tx = await solanaRpc(rpcUrl, "getTransaction", [
      sig,
      { encoding: "jsonParsed", maxSupportedTransactionVersion: 0 },
    ]);
    if (!tx) {
      throw new Error(`Transaction not found on Solana RPC: ${sig}`);
    }
    if (tx.meta?.err) {
      throw new Error(`Solana transaction failed on-chain (${sig}): ${JSON.stringify(tx.meta.err)}`);
    }
    const memos = extractProtocolMemosFromTx(tx);
    if (args.tx && memos.length === 0) {
      throw new Error(`No Comment Protocol SPL Memo found in transaction ${sig}`);
    }
    for (const memo of memos) {
      const payload = await fetchIpfsJson(memo.m);
      let result;
      if (memo.t === "actions") {
        result = await verifyActionBundle(payload, memo.r);
      } else if (memo.t === "tally") {
        result = await verifyTallyReceipt(payload, memo.vr, fetchIpfsJson);
      } else {
        result = await verifyCommentManifest(payload, memo.r, fetchIpfsJson);
      }
      verifiedBatches.push({
        txSignature: sig,
        blockTime: tx?.blockTime ? new Date(tx.blockTime * 1000).toISOString() : null,
        cid: memo.m,
        ...result,
      });
    }
  }

  let safeRpcUrl = rpcUrl;
  try {
    safeRpcUrl = new URL(rpcUrl).origin;
  } catch {
    safeRpcUrl = "[REDACTED]";
  }

  console.log(
    JSON.stringify(
      {
        ok: true,
        rpcUrl: safeRpcUrl,
        scannedTransactions: txSigs.length,
        verifiedBatches: verifiedBatches.length,
        batches: verifiedBatches,
      },
      null,
      2,
    ),
  );
}

main().catch((err) => {
  console.error("Verification failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
