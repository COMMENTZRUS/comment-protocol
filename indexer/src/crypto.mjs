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

export function base58Decode(input) {
  if (typeof input !== "string" || input.length === 0) {
    throw new Error("Invalid base58 string");
  }
  const bytes = [0];
  for (let i = 0; i < input.length; i++) {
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
  for (let i = 0; i < input.length && input[i] === "1"; i++) {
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
  const digits = [0];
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
    typeof comment.author !== "string" ||
    typeof comment.target_hash !== "string" ||
    typeof comment.body !== "string" ||
    typeof comment.created_at !== "string" ||
    typeof comment.nonce !== "string" ||
    typeof comment.client !== "string" ||
    typeof comment.signature !== "string"
  ) {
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

export function leafHashForComment(meta) {
  return createHash("sha256")
    .update(LEAF_DOMAIN_PREFIX)
    .update(JSON.stringify(meta), "utf8")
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
    !HEX_32_RE.test(leafHex) ||
    !HEX_32_RE.test(rootHex) ||
    !Number.isInteger(leafIndex) ||
    leafIndex < 0
  ) {
    return false;
  }
  let computed = Buffer.from(leafHex, "hex");
  let idx = leafIndex;
  for (const sibHex of proof) {
    if (typeof sibHex !== "string" || !HEX_32_RE.test(sibHex)) return false;
    const sib = Buffer.from(sibHex, "hex");
    computed = idx % 2 === 0 ? hashPair(computed, sib) : hashPair(sib, computed);
    idx = Math.floor(idx / 2);
  }
  if (idx !== 0) return false;
  return timingSafeEqual(computed, Buffer.from(rootHex, "hex"));
}
