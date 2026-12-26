import { createHash, createPublicKey, timingSafeEqual, verify as ed25519Verify } from "node:crypto";

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const BASE58_MAP = new Map(
  Array.from(BASE58_ALPHABET).map((ch, idx) => [ch, idx]),
);

// ASN.1 SPKI DER prefix for a raw 32-byte Ed25519 public key (RFC 8410)
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

export const LEAF_DOMAIN_PREFIX = Buffer.from([0x00]);
export const NODE_DOMAIN_PREFIX = Buffer.from([0x01]);
export const HEX_32_RE = /^[a-f0-9]{64}$/;
export const HEX_32_ANY_RE = /^[a-fA-F0-9]{64}$/;
export const MAX_BODY_LENGTH = 4000;
export const MAX_BASE58_INPUT_LENGTH = 128;
export const SINGLE_LINE_CONTROL_RE =
  /[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;
const STRICT_RFC3339_UTC_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?Z$/;
export const MAX_MERKLE_PROOF_DEPTH = 64;
const FORBIDDEN_JSON_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_JSON_DEPTH = 16;

/**
 * Strictly parses an RFC-3339 UTC timestamp (`YYYY-MM-DDTHH:MM:SS[.f{1..9}]Z`)
 * with Gregorian calendar bounds (`2024..=2100`), matching `contracts/zk-tally`
 * and `src/lib/protocol/canonical-action.ts`.
 */
export function parseStrictRfc3339Utc(iso) {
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
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    return null;
  }
  const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const maxDay =
    month === 2
      ? isLeap
        ? 29
        : 28
      : month === 4 || month === 6 || month === 9 || month === 11
        ? 30
        : 31;
  if (day > maxDay) return null;

  const fracPadded = (m[7] ?? "").padEnd(9, "0");
  const msPart = Number(fracPadded.slice(0, 3));
  const subMsNanos = Number(fracPadded.slice(3, 9));
  const epochMs = Date.UTC(year, month - 1, day, hour, minute, second, msPart);
  if (!Number.isFinite(epochMs)) return null;
  return { epochMs, subMsNanos };
}

// Ed25519 curve order L, field prime p, and canonical 8-torsion small-order points
const ED25519_L =
  (1n << 252n) + 27742317777372353535851937790883648493n;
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

const TRACKING_PARAMS = new Set([
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_term",
  "utm_content",
  "fbclid",
  "gclid",
  "token",
  "access_token",
  "id_token",
  "refresh_token",
  "auth",
  "auth_token",
  "authorization",
  "bearer",
  "key",
  "api_key",
  "apikey",
  "secret",
  "client_secret",
  "private_key",
  "password",
  "passwd",
  "pwd",
  "code",
  "state",
  "sig",
  "signature",
  "session",
  "session_id",
  "session_token",
  "sid",
  "jwt",
  "reset",
  "invite",
  "credential",
  "credentials",
  "csrf_token",
  "magic_token",
  "samlrequest",
  "samlresponse",
  "nonce",
]);

const STRIPPED_PARAM_PREFIXES = ["x-amz-", "x-goog-", "oauth_"];

function isStrippedQueryParam(rawKey) {
  const key = rawKey.toLowerCase();
  if (TRACKING_PARAMS.has(key)) return true;
  for (const prefix of STRIPPED_PARAM_PREFIXES) {
    if (key.startsWith(prefix)) return true;
  }
  return false;
}

function compareCodePoints(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function normalizeUrlTarget(raw) {
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    return raw.trim().toLowerCase();
  }
  url.protocol = url.protocol.toLowerCase();
  url.hostname = url.hostname.toLowerCase();
  url.username = "";
  url.password = "";
  if (
    (url.protocol === "https:" && url.port === "443") ||
    (url.protocol === "http:" && url.port === "80")
  ) {
    url.port = "";
  }
  url.hash = "";
  if (url.pathname.length > 1 && url.pathname.endsWith("/")) {
    url.pathname = url.pathname.replace(/\/+$/, "") || "/";
  }
  const params = [...url.searchParams.entries()]
    .filter(([key]) => !isStrippedQueryParam(key))
    .sort(([ak, av], [bk, bv]) => {
      const cmp = compareCodePoints(ak, bk);
      return cmp !== 0 ? cmp : compareCodePoints(av, bv);
    });
  url.search = "";
  for (const [key, value] of params) {
    url.searchParams.append(key, value);
  }
  return url.toString();
}

export function normalizeTargetId(type, id) {
  const trimmed = id.trim();
  if (type === "url") return normalizeUrlTarget(trimmed);
  if (type === "domain") return trimmed.toLowerCase().replace(/^www\./, "");
  if (type === "solana_account" || type === "token_mint" || type === "nft_mint") {
    return trimmed;
  }
  if (type === "transaction") {
    return /^0x/i.test(trimmed) ? trimmed.toLowerCase() : trimmed;
  }
  return trimmed;
}

export function computeTargetHash(type, id) {
  return sha256Hex(`${type}:${normalizeTargetId(type, id)}`);
}

function isNonEmptySingleLineString(val) {
  return (
    typeof val === "string" &&
    val.length > 0 &&
    !SINGLE_LINE_CONTROL_RE.test(val)
  );
}

function isSingleLineString(val) {
  return typeof val === "string" && !SINGLE_LINE_CONTROL_RE.test(val);
}

export function base58Decode(input) {
  if (
    typeof input !== "string" ||
    input.length === 0 ||
    input.length > MAX_BASE58_INPUT_LENGTH
  ) {
    throw new Error("Invalid base58 string");
  }
  let leadingOnes = 0;
  while (leadingOnes < input.length && input[leadingOnes] === "1") {
    leadingOnes++;
  }
  const bytes = [];
  for (let i = leadingOnes; i < input.length; i++) {
    const val = BASE58_MAP.get(input[i]);
    if (val === undefined) {
      throw new Error(`Invalid base58 character at index ${i}`);
    }
    let carry = val;
    for (let j = 0; j < bytes.length; j++) {
      carry += bytes[j] * 58;
      bytes[j] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  for (let i = 0; i < leadingOnes; i++) {
    bytes.push(0);
  }
  return Buffer.from(bytes.reverse());
}

export function base58Encode(buf) {
  const bytes = Buffer.from(buf);
  let leadingZeros = 0;
  while (leadingZeros < bytes.length && bytes[leadingZeros] === 0) {
    leadingZeros++;
  }
  const digits = [];
  for (let i = leadingZeros; i < bytes.length; i++) {
    let carry = bytes[i];
    for (let j = 0; j < digits.length; j++) {
      carry += digits[j] << 8;
      digits[j] = carry % 58;
      carry = (carry / 58) | 0;
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = (carry / 58) | 0;
    }
  }
  let out = "1".repeat(leadingZeros);
  for (let i = digits.length - 1; i >= 0; i--) {
    out += BASE58_ALPHABET[digits[i]];
  }
  return out;
}

export function sha256Hex(input) {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

function sortKeysDeep(value, depth = 0) {
  if (depth > MAX_JSON_DEPTH) {
    throw new Error("canonicalJson exceeded max nesting depth");
  }
  if (value !== null && typeof value === "object") {
    if (typeof value.toJSON === "function") {
      return sortKeysDeep(value.toJSON(), depth + 1);
    }
    if (Array.isArray(value)) return value.map((item) => sortKeysDeep(item, depth + 1));
    const out = Object.create(null);
    for (const k of Object.keys(value).sort()) {
      if (FORBIDDEN_JSON_KEYS.has(k)) {
        throw new Error(`Forbidden key in canonicalJson: ${k}`);
      }
      if (value[k] !== undefined) out[k] = sortKeysDeep(value[k], depth + 1);
    }
    return out;
  }
  return value;
}

export function canonicalJson(obj) {
  return JSON.stringify(sortKeysDeep(obj, 0));
}

export function computeContentAddressedCommentId(comment) {
  return sha256Hex(canonicalJson(comment));
}

export function verifyEd25519Detached(message, signatureB58, pubkeyB58) {
  try {
    if (typeof signatureB58 !== "string" || typeof pubkeyB58 !== "string") return false;
    const pkBytes = base58Decode(pubkeyB58);
    const sigBytes = base58Decode(signatureB58);
    if (pkBytes.length !== 32 || sigBytes.length !== 64) return false;
    if (!isCanonicalEd25519PointBytes(pkBytes) || isLowOrderEd25519Point(pkBytes)) {
      return false;
    }
    const rBytes = sigBytes.subarray(0, 32);
    const sBytes = sigBytes.subarray(32, 64);
    if (!isCanonicalEd25519PointBytes(rBytes) || isLowOrderEd25519Point(rBytes)) {
      return false;
    }
    if (bytesToLeBigInt(sBytes) >= ED25519_L) return false;
    const keyObj = createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, pkBytes]),
      format: "der",
      type: "spki",
    });
    return ed25519Verify(null, Buffer.from(message, "utf8"), keyObj, sigBytes);
  } catch {
    return false;
  }
}

export function verifyCanonicalComment(comment) {
  if (!comment || typeof comment !== "object") return false;
  if (comment.protocol !== "comment-protocol" || comment.schema !== "comment.v1") {
    return false;
  }
  if (
    !isNonEmptySingleLineString(comment.author) ||
    !isNonEmptySingleLineString(comment.target_hash) ||
    typeof comment.body !== "string" ||
    !isNonEmptySingleLineString(comment.created_at) ||
    !isNonEmptySingleLineString(comment.nonce) ||
    !isNonEmptySingleLineString(comment.client) ||
    !isNonEmptySingleLineString(comment.signature)
  ) {
    return false;
  }
  if (!HEX_32_RE.test(comment.target_hash)) return false;
  if (comment.body.length === 0 || comment.body.length > MAX_BODY_LENGTH) return false;
  if (!parseStrictRfc3339Utc(comment.created_at)) {
    return false;
  }
  if (
    comment.parent !== null &&
    comment.parent !== undefined &&
    !isSingleLineString(comment.parent)
  ) {
    return false;
  }
  if (
    !comment.target ||
    typeof comment.target !== "object" ||
    !isNonEmptySingleLineString(comment.target.type) ||
    typeof comment.target.id !== "string" ||
    comment.target.id.trim().length === 0 ||
    SINGLE_LINE_CONTROL_RE.test(comment.target.id)
  ) {
    return false;
  }
  if (comment.target.type === "url") {
    try {
      const parsedUrl = new URL(comment.target.id);
      if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
        return false;
      }
      if (parsedUrl.port === "0" || (parsedUrl.port !== "" && Number(parsedUrl.port) === 0)) {
        return false;
      }
    } catch {
      return false;
    }
  }
  const normalizedTargetId = normalizeTargetId(comment.target.type, comment.target.id);
  if (comment.target.id !== normalizedTargetId) {
    return false;
  }
  const normalizedHash = computeTargetHash(comment.target.type, comment.target.id);
  if (comment.target_hash !== normalizedHash) {
    return false;
  }

  const parent = comment.parent ?? "";
  const msg = [
    "COMMENT_PROTOCOL_COMMENT_V1",
    comment.schema,
    comment.author,
    comment.target_hash,
    parent,
    sha256Hex(comment.body),
    comment.created_at,
    comment.nonce,
    comment.client,
  ].join("\n");
  return verifyEd25519Detached(msg, comment.signature, comment.author);
}

export function verifyCanonicalVote(vote) {
  if (!vote || typeof vote !== "object") return false;
  if (vote.protocol !== "comment-protocol" || vote.schema !== "vote.v1") {
    return false;
  }
  if (vote.value !== 1 && vote.value !== -1 && vote.value !== 0) return false;
  if (
    !isNonEmptySingleLineString(vote.voter) ||
    !isNonEmptySingleLineString(vote.comment_id) ||
    !isNonEmptySingleLineString(vote.comment_cid_hash) ||
    !isNonEmptySingleLineString(vote.created_at) ||
    !isNonEmptySingleLineString(vote.nonce) ||
    !isNonEmptySingleLineString(vote.client) ||
    !isNonEmptySingleLineString(vote.signature)
  ) {
    return false;
  }
  if (!HEX_32_RE.test(vote.comment_cid_hash)) return false;
  if (!parseStrictRfc3339Utc(vote.created_at)) {
    return false;
  }
  const msg = [
    "COMMENT_PROTOCOL_VOTE_V1",
    vote.schema,
    vote.voter,
    vote.comment_id,
    vote.comment_cid_hash,
    String(vote.value),
    vote.created_at,
    vote.nonce,
    vote.client,
  ].join("\n");
  return verifyEd25519Detached(msg, vote.signature, vote.voter);
}

export function verifyCanonicalDelete(del) {
  if (!del || typeof del !== "object") return false;
  if (del.protocol !== "comment-protocol" || del.schema !== "delete.v1") {
    return false;
  }
  if (
    !isNonEmptySingleLineString(del.author) ||
    !isNonEmptySingleLineString(del.comment_id) ||
    !isNonEmptySingleLineString(del.comment_cid_hash) ||
    !isNonEmptySingleLineString(del.created_at) ||
    !isNonEmptySingleLineString(del.nonce) ||
    !isNonEmptySingleLineString(del.client) ||
    !isNonEmptySingleLineString(del.signature)
  ) {
    return false;
  }
  if (!HEX_32_RE.test(del.comment_cid_hash)) return false;
  if (!parseStrictRfc3339Utc(del.created_at)) {
    return false;
  }
  const msg = [
    "COMMENT_PROTOCOL_DELETE_V1",
    del.schema,
    del.author,
    del.comment_id,
    del.comment_cid_hash,
    del.created_at,
    del.nonce,
    del.client,
  ].join("\n");
  return verifyEd25519Detached(msg, del.signature, del.author);
}

export function verifyCanonicalModeration(mod) {
  if (!mod || typeof mod !== "object") return false;
  if (mod.protocol !== "comment-protocol" || mod.schema !== "moderation.v1") {
    return false;
  }
  if (mod.action !== "hide" && mod.action !== "unhide" && mod.action !== "warn") {
    return false;
  }
  if (
    !isNonEmptySingleLineString(mod.moderator) ||
    !isNonEmptySingleLineString(mod.comment_id) ||
    !isNonEmptySingleLineString(mod.note_hash) ||
    !isNonEmptySingleLineString(mod.created_at) ||
    !isNonEmptySingleLineString(mod.nonce) ||
    !isNonEmptySingleLineString(mod.client) ||
    !isNonEmptySingleLineString(mod.signature)
  ) {
    return false;
  }
  if (!HEX_32_RE.test(mod.note_hash)) return false;
  if (!parseStrictRfc3339Utc(mod.created_at)) {
    return false;
  }
  const msg = [
    "COMMENT_PROTOCOL_MODERATION_V1",
    mod.schema,
    mod.moderator,
    mod.comment_id,
    mod.action,
    mod.note_hash,
    mod.created_at,
    mod.nonce,
    mod.client,
  ].join("\n");
  return verifyEd25519Detached(msg, mod.signature, mod.moderator);
}

export function leafHashForComment(meta) {
  return createHash("sha256")
    .update(LEAF_DOMAIN_PREFIX)
    .update(JSON.stringify(meta), "utf8")
    .digest();
}

export function leafHashForAction(action) {
  return createHash("sha256")
    .update(LEAF_DOMAIN_PREFIX)
    .update(canonicalJson(action), "utf8")
    .digest();
}

export function hashPair(left, right) {
  return createHash("sha256")
    .update(NODE_DOMAIN_PREFIX)
    .update(left)
    .update(right)
    .digest();
}

export function buildMerkleTree(leaves) {
  if (!leaves || leaves.length === 0) {
    throw new Error("Cannot build empty Merkle tree");
  }
  const layers = [leaves.map((l) => Buffer.from(l))];
  while (layers[layers.length - 1].length > 1) {
    const prev = layers[layers.length - 1];
    const next = [];
    for (let i = 0; i < prev.length; i += 2) {
      const left = prev[i];
      const right = i + 1 < prev.length ? prev[i + 1] : prev[i];
      next.push(hashPair(left, right));
    }
    layers.push(next);
  }
  return { root: layers[layers.length - 1][0], layers };
}

export function merkleProofForLeaf(layers, leafIndex) {
  if (
    !Number.isInteger(leafIndex) ||
    leafIndex < 0 ||
    !Array.isArray(layers) ||
    layers.length === 0 ||
    leafIndex >= layers[0].length
  ) {
    throw new Error("Invalid leafIndex");
  }
  const proof = [];
  let idx = leafIndex;
  for (let level = 0; level < layers.length - 1; level++) {
    const layer = layers[level];
    const siblingIdx = idx % 2 === 0 ? idx + 1 : idx - 1;
    const sibling =
      siblingIdx >= 0 && siblingIdx < layer.length ? layer[siblingIdx] : layer[idx];
    proof.push(sibling.toString("hex"));
    idx = Math.floor(idx / 2);
  }
  return proof;
}

export function verifyMerkleProof(leafHex, leafIndex, proof, rootHex) {
  if (
    typeof leafHex !== "string" ||
    typeof rootHex !== "string" ||
    !Array.isArray(proof) ||
    proof.length > MAX_MERKLE_PROOF_DEPTH ||
    !HEX_32_ANY_RE.test(leafHex) ||
    !HEX_32_ANY_RE.test(rootHex) ||
    !Number.isInteger(leafIndex) ||
    leafIndex < 0
  ) {
    return false;
  }
  let computed = Buffer.from(leafHex, "hex");
  let idx = leafIndex;
  for (const sibHex of proof) {
    if (typeof sibHex !== "string" || !HEX_32_ANY_RE.test(sibHex)) return false;
    const sib = Buffer.from(sibHex, "hex");
    computed = idx % 2 === 0 ? hashPair(computed, sib) : hashPair(sib, computed);
    idx = Math.floor(idx / 2);
  }
  if (idx !== 0) return false;
  return timingSafeEqual(computed, Buffer.from(rootHex, "hex"));
}
