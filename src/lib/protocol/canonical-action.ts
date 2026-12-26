import { createHash } from "node:crypto";
import { canonicalJson as sdkCanonicalJson } from "@commentzrus/protocol-sdk";
import { PROTOCOL_NAME } from "./constants";
import { UNSAFE_SINGLE_LINE_RE } from "./canonical-comment";
import {
  isCanonicalBase58Ed25519Signature,
  isValidSolanaPubkey,
  verifyEd25519Strict,
} from "./signature";
import { sha256Hex } from "./target";

export const VOTE_SCHEMA = "vote.v1";
export const VOTE_SIGNATURE_DOMAIN = "COMMENT_PROTOCOL_VOTE_V1";

export const DELETE_SCHEMA = "delete.v1";
export const DELETE_SIGNATURE_DOMAIN = "COMMENT_PROTOCOL_DELETE_V1";

export const MODERATION_SCHEMA = "moderation.v1";
export const MODERATION_SIGNATURE_DOMAIN = "COMMENT_PROTOCOL_MODERATION_V1";

const LEAF_DOMAIN_PREFIX = Buffer.from([0x00]);
const MAX_CLOCK_SKEW_MS = 10 * 60 * 1000;
const HEX_32_RE = /^[a-f0-9]{64}$/;
const NONCE_RE = /^[A-Za-z0-9._:-]{1,128}$/;
export const STRICT_RFC3339_UTC_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?Z$/;

export type ParsedRfc3339Utc = {
  epochMs: number;
  subMsNanos: number;
};

/**
 * Strictly parses an RFC-3339 UTC timestamp (`YYYY-MM-DDTHH:MM:SS[.f{1..9}]Z`)
 * with Gregorian calendar validation, matching `contracts/zk-tally`'s `parse_rfc3339_utc`.
 */
export function parseStrictRfc3339Utc(iso: string): ParsedRfc3339Utc | null {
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

/**
 * Compares two strict RFC-3339 UTC timestamps at full nanosecond precision.
 * Returns -1 if `a < b`, 0 if `a == b`, 1 if `a > b`, or `null` if either is invalid.
 */
export function compareRfc3339Utc(a: string, b: string): number | null {
  const pa = parseStrictRfc3339Utc(a);
  const pb = parseStrictRfc3339Utc(b);
  if (!pa || !pb) return null;
  if (pa.epochMs !== pb.epochMs) return pa.epochMs < pb.epochMs ? -1 : 1;
  if (pa.subMsNanos !== pb.subMsNanos) return pa.subMsNanos < pb.subMsNanos ? -1 : 1;
  return 0;
}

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
  if (UNSAFE_SINGLE_LINE_RE.test(value)) {
    throw new Error(`Invalid control character in signed field: ${name}`);
  }
}

export function canonicalActionJson(action: CanonicalActionV1): string {
  return sdkCanonicalJson(action);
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

export function isTimestampWithinWindow(iso: string, nowMs = Date.now()): boolean {
  const parsed = parseStrictRfc3339Utc(iso);
  if (!parsed) return false;
  return Math.abs(nowMs - parsed.epochMs) <= MAX_CLOCK_SKEW_MS;
}

export function verifySignedVote(vote: CanonicalVoteV1): boolean {
  try {
    return verifyEd25519Strict(buildVoteSignatureMessage(vote), vote.signature, vote.voter);
  } catch {
    return false;
  }
}

export function verifySignedDelete(del: CanonicalDeleteV1): boolean {
  try {
    return verifyEd25519Strict(buildDeleteSignatureMessage(del), del.signature, del.author);
  } catch {
    return false;
  }
}

export function verifySignedModeration(mod: CanonicalModerationV1): boolean {
  try {
    return verifyEd25519Strict(buildModerationSignatureMessage(mod), mod.signature, mod.moderator);
  } catch {
    return false;
  }
}

function isValidSingleLineBounded(value: string, maxLen: number): boolean {
  return value.length > 0 && value.length <= maxLen && !UNSAFE_SINGLE_LINE_RE.test(value);
}

export function parseSignedVote(raw: unknown): CanonicalVoteV1 | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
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
  const voter = r.voter.trim();
  const comment_id = r.comment_id.trim();
  const comment_cid_hash = r.comment_cid_hash.trim();
  const created_at = r.created_at.trim();
  const nonce = r.nonce.trim();
  const client = r.client.trim();
  const signature = r.signature.trim();

  if (
    !isValidSingleLineBounded(voter, 48) ||
    !isValidSolanaPubkey(voter) ||
    !isValidSingleLineBounded(comment_id, 128) ||
    !HEX_32_RE.test(comment_cid_hash) ||
    !parseStrictRfc3339Utc(created_at) ||
    !NONCE_RE.test(nonce) ||
    !isValidSingleLineBounded(client, 128) ||
    !isValidSingleLineBounded(signature, 96) ||
    !isCanonicalBase58Ed25519Signature(signature)
  ) {
    return null;
  }

  return {
    protocol: PROTOCOL_NAME,
    schema: VOTE_SCHEMA,
    voter,
    comment_id,
    comment_cid_hash,
    value: r.value,
    created_at,
    nonce,
    client,
    signature,
  };
}

export function parseSignedDelete(raw: unknown): CanonicalDeleteV1 | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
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
  const author = r.author.trim();
  const comment_id = r.comment_id.trim();
  const comment_cid_hash = r.comment_cid_hash.trim();
  const created_at = r.created_at.trim();
  const nonce = r.nonce.trim();
  const client = r.client.trim();
  const signature = r.signature.trim();

  if (
    !isValidSingleLineBounded(author, 48) ||
    !isValidSolanaPubkey(author) ||
    !isValidSingleLineBounded(comment_id, 128) ||
    !HEX_32_RE.test(comment_cid_hash) ||
    !parseStrictRfc3339Utc(created_at) ||
    !NONCE_RE.test(nonce) ||
    !isValidSingleLineBounded(client, 128) ||
    !isValidSingleLineBounded(signature, 96) ||
    !isCanonicalBase58Ed25519Signature(signature)
  ) {
    return null;
  }

  return {
    protocol: PROTOCOL_NAME,
    schema: DELETE_SCHEMA,
    author,
    comment_id,
    comment_cid_hash,
    created_at,
    nonce,
    client,
    signature,
  };
}

export function parseSignedModeration(raw: unknown): CanonicalModerationV1 | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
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
  const moderator = r.moderator.trim();
  const comment_id = r.comment_id.trim();
  const note_hash = r.note_hash.trim();
  const created_at = r.created_at.trim();
  const nonce = r.nonce.trim();
  const client = r.client.trim();
  const signature = r.signature.trim();

  if (
    !isValidSingleLineBounded(moderator, 48) ||
    !isValidSolanaPubkey(moderator) ||
    !isValidSingleLineBounded(comment_id, 128) ||
    !HEX_32_RE.test(note_hash) ||
    !parseStrictRfc3339Utc(created_at) ||
    !NONCE_RE.test(nonce) ||
    !isValidSingleLineBounded(client, 128) ||
    !isValidSingleLineBounded(signature, 96) ||
    !isCanonicalBase58Ed25519Signature(signature)
  ) {
    return null;
  }

  return {
    protocol: PROTOCOL_NAME,
    schema: MODERATION_SCHEMA,
    moderator,
    comment_id,
    action: r.action,
    note_hash,
    created_at,
    nonce,
    client,
    signature,
  };
}
