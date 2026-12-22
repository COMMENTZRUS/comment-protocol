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
export const SINGLE_LINE_CONTROL_RE = /[\r\n\0]/;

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
  if (typeof input !== "string" || input.length === 0) {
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

function sortKeysDeep(value) {
  if (value !== null && typeof value === "object") {
    if (typeof value.toJSON === "function") {
      return sortKeysDeep(value.toJSON());
    }
    if (Array.isArray(value)) return value.map(sortKeysDeep);
    const out = {};
    for (const k of Object.keys(value).sort()) {
      if (value[k] !== undefined) out[k] = sortKeysDeep(value[k]);
    }
    return out;
  }
  return value;
}

export function canonicalJson(obj) {
  return JSON.stringify(sortKeysDeep(obj));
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
  if (!Number.isFinite(Date.parse(comment.created_at))) return false;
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
  const normalizedHash = computeTargetHash(comment.target.type, comment.target.id);
  const rawHash = sha256Hex(`${comment.target.type}:${comment.target.id}`);
  if (comment.target_hash !== normalizedHash && comment.target_hash !== rawHash) {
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
  if (!Number.isFinite(Date.parse(vote.created_at))) return false;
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
  if (!Number.isFinite(Date.parse(del.created_at))) return false;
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
  if (!Number.isFinite(Date.parse(mod.created_at))) return false;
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
