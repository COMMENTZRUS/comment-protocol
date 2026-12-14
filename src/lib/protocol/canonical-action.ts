import { createHash } from "node:crypto";
import bs58 from "bs58";
import nacl from "tweetnacl";
import { PROTOCOL_NAME } from "./constants";
import { sha256Hex } from "./target";

export const VOTE_SCHEMA = "vote.v1";
export const VOTE_SIGNATURE_DOMAIN = "COMMENT_PROTOCOL_VOTE_V1";

export const DELETE_SCHEMA = "delete.v1";
export const DELETE_SIGNATURE_DOMAIN = "COMMENT_PROTOCOL_DELETE_V1";

export const MODERATION_SCHEMA = "moderation.v1";
export const MODERATION_SIGNATURE_DOMAIN = "COMMENT_PROTOCOL_MODERATION_V1";

const LEAF_DOMAIN_PREFIX = Buffer.from([0x00]);
const SINGLE_LINE_CONTROL_RE = /[\r\n\0]/;
const MAX_CLOCK_SKEW_MS = 10 * 60 * 1000;

export type CanonicalVoteV1 = {
  protocol: typeof PROTOCOL_NAME;
  schema: typeof VOTE_SCHEMA;
  voter: string;
  comment_id: string;
  comment_cid_hash: string;
  /** 1 = upvote, -1 = downvote, 0 = retract */
  value: 1 | -1 | 0;
  created_at: string;
  nonce: string;
  client: string;
  signature: string;
};

export type CanonicalDeleteV1 = {
  protocol: typeof PROTOCOL_NAME;
  schema: typeof DELETE_SCHEMA;
  author: string;
  comment_id: string;
  comment_cid_hash: string;
  created_at: string;
  nonce: string;
  client: string;
  signature: string;
};

export type CanonicalModerationV1 = {
  protocol: typeof PROTOCOL_NAME;
  schema: typeof MODERATION_SCHEMA;
  moderator: string;
  comment_id: string;
  action: "hide" | "unhide" | "warn";
  note_hash: string;
  created_at: string;
  nonce: string;
  client: string;
  signature: string;
};

export type CanonicalActionV1 =
  | CanonicalVoteV1
  | CanonicalDeleteV1
  | CanonicalModerationV1;

function assertSingleLine(name: string, value: string): void {
  if (SINGLE_LINE_CONTROL_RE.test(value)) {
    throw new Error(`Invalid control character in signed field: ${name}`);
  }
}

function sortKeysDeep(value: unknown): unknown {
  if (value !== null && typeof value === "object") {
    if (Array.isArray(value)) return value.map(sortKeysDeep);
    const rec = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(rec).sort()) {
      const v = rec[k];
      if (v !== undefined) out[k] = sortKeysDeep(v);
    }
    return out;
  }
  return value;
}

export function canonicalActionJson(action: CanonicalActionV1): string {
  return JSON.stringify(sortKeysDeep(action));
}

/**
 * RFC-6962 domain-separated leaf hash for any signed action (`vote.v1`, `delete.v1`, `moderation.v1`).
 * Uses only the self-contained canonical JSON (zero internal Postgres IDs) so the Option 2A
 * ZK circuit can recompute identical leaf hashes directly from IPFS bundles.
 */
export function leafHashForAction(action: CanonicalActionV1): Buffer {
  return createHash("sha256")
    .update(LEAF_DOMAIN_PREFIX)
    .update(canonicalActionJson(action), "utf8")
    .digest();
}

export function buildVoteSignatureMessage(
  vote: Omit<CanonicalVoteV1, "signature">,
): string {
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

export function buildDeleteSignatureMessage(
  del: Omit<CanonicalDeleteV1, "signature">,
): string {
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

export function buildModerationSignatureMessage(
  mod: Omit<CanonicalModerationV1, "signature">,
): string {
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

export function noteHashForModeration(note: string | null | undefined): string {
  return sha256Hex((note ?? "").trim());
}

function verifyEd25519(messageStr: string, signatureB58: string, pubkeyB58: string): boolean {
  try {
    const pub = bs58.decode(pubkeyB58);
    if (pub.length !== 32) return false;
    const sig = bs58.decode(signatureB58);
    if (sig.length !== 64) return false;
    const msg = new TextEncoder().encode(messageStr);
    return nacl.sign.detached.verify(msg, sig, pub);
  } catch {
    return false;
  }
}

export function isTimestampWithinWindow(iso: string, nowMs = Date.now()): boolean {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return false;
  return Math.abs(nowMs - ts) <= MAX_CLOCK_SKEW_MS;
}

export function verifySignedVote(vote: CanonicalVoteV1): boolean {
  try {
    return verifyEd25519(buildVoteSignatureMessage(vote), vote.signature, vote.voter);
  } catch {
    return false;
  }
}

export function verifySignedDelete(del: CanonicalDeleteV1): boolean {
  try {
    return verifyEd25519(buildDeleteSignatureMessage(del), del.signature, del.author);
  } catch {
    return false;
  }
}

export function verifySignedModeration(mod: CanonicalModerationV1): boolean {
  try {
    return verifyEd25519(buildModerationSignatureMessage(mod), mod.signature, mod.moderator);
  } catch {
    return false;
  }
}

export function parseSignedVote(raw: unknown): CanonicalVoteV1 | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (
    r.protocol !== PROTOCOL_NAME ||
    r.schema !== VOTE_SCHEMA ||
    typeof r.voter !== "string" ||
    typeof r.comment_id !== "string" ||
    typeof r.comment_cid_hash !== "string" ||
    (r.value !== 1 && r.value !== -1 && r.value !== 0) ||
    typeof r.created_at !== "string" ||
    typeof r.nonce !== "string" ||
    typeof r.client !== "string" ||
    typeof r.signature !== "string"
  ) {
    return null;
  }
  if (!r.voter.trim() || !r.comment_id.trim() || !r.nonce.trim() || !r.client.trim()) {
    return null;
  }
  return {
    protocol: PROTOCOL_NAME,
    schema: VOTE_SCHEMA,
    voter: r.voter.trim(),
    comment_id: r.comment_id.trim(),
    comment_cid_hash: r.comment_cid_hash.trim(),
    value: r.value,
    created_at: r.created_at.trim(),
    nonce: r.nonce.trim(),
    client: r.client.trim(),
    signature: r.signature.trim(),
  };
}

export function parseSignedDelete(raw: unknown): CanonicalDeleteV1 | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (
    r.protocol !== PROTOCOL_NAME ||
    r.schema !== DELETE_SCHEMA ||
    typeof r.author !== "string" ||
    typeof r.comment_id !== "string" ||
    typeof r.comment_cid_hash !== "string" ||
    typeof r.created_at !== "string" ||
    typeof r.nonce !== "string" ||
    typeof r.client !== "string" ||
    typeof r.signature !== "string"
  ) {
    return null;
  }
  if (!r.author.trim() || !r.comment_id.trim() || !r.nonce.trim() || !r.client.trim()) {
    return null;
  }
  return {
    protocol: PROTOCOL_NAME,
    schema: DELETE_SCHEMA,
    author: r.author.trim(),
    comment_id: r.comment_id.trim(),
    comment_cid_hash: r.comment_cid_hash.trim(),
    created_at: r.created_at.trim(),
    nonce: r.nonce.trim(),
    client: r.client.trim(),
    signature: r.signature.trim(),
  };
}

export function parseSignedModeration(raw: unknown): CanonicalModerationV1 | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (
    r.protocol !== PROTOCOL_NAME ||
    r.schema !== MODERATION_SCHEMA ||
    typeof r.moderator !== "string" ||
    typeof r.comment_id !== "string" ||
    (r.action !== "hide" && r.action !== "unhide" && r.action !== "warn") ||
    typeof r.note_hash !== "string" ||
    typeof r.created_at !== "string" ||
    typeof r.nonce !== "string" ||
    typeof r.client !== "string" ||
    typeof r.signature !== "string"
  ) {
    return null;
  }
  if (!r.moderator.trim() || !r.comment_id.trim() || !r.nonce.trim() || !r.client.trim()) {
    return null;
  }
  return {
    protocol: PROTOCOL_NAME,
    schema: MODERATION_SCHEMA,
    moderator: r.moderator.trim(),
    comment_id: r.comment_id.trim(),
    action: r.action,
    note_hash: r.note_hash.trim(),
    created_at: r.created_at.trim(),
    nonce: r.nonce.trim(),
    client: r.client.trim(),
    signature: r.signature.trim(),
  };
}
