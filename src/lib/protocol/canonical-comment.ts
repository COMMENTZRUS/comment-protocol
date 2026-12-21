import { randomBytes } from "node:crypto";
import type { BodyFormat, CanonicalCommentV1, CommentTarget } from "./constants";
import { COMMENT_SCHEMA, PROTOCOL_NAME, SIGNATURE_DOMAIN } from "./constants";
import { sha256Hex, targetHash } from "./target";

export function generateNonce(): string {
  return randomBytes(16).toString("base64url");
}

export type BuildCommentInput = {
  author: string;
  target: CommentTarget;
  body: string;
  body_format?: BodyFormat;
  parent?: string | null;
  nonce?: string;
  client: string;
  created_at?: string;
  language?: string;
  app_context?: Record<string, unknown>;
};

export function buildUnsignedComment(input: BuildCommentInput): Omit<CanonicalCommentV1, "signature"> {
  const body = input.body.trim();
  const created_at = input.created_at ?? new Date().toISOString();
  const nonce = input.nonce ?? generateNonce();
  const target_hash = targetHash(input.target.type, input.target.id);
  return {
    protocol: PROTOCOL_NAME,
    schema: COMMENT_SCHEMA,
    author: input.author,
    target: {
      type: input.target.type,
      id: input.target.type === "url" ? input.target.id : input.target.id.trim(),
    },
    target_hash,
    parent: input.parent ?? null,
    body,
    body_format: input.body_format ?? "plain_text",
    created_at,
    nonce,
    client: input.client,
    ...(input.language ? { language: input.language } : {}),
    ...(input.app_context ? { app_context: input.app_context } : {}),
  };
}

const SINGLE_LINE_CONTROL_RE = /[\r\n\0]/;

function assertSingleLineSignedField(name: string, value: string): void {
  if (SINGLE_LINE_CONTROL_RE.test(value)) {
    throw new Error(`Invalid control character in signed field: ${name}`);
  }
}

export function buildSignatureMessage(
  comment: Omit<CanonicalCommentV1, "signature">,
): string {
  const parent = comment.parent ?? "";
  assertSingleLineSignedField("schema", comment.schema);
  assertSingleLineSignedField("author", comment.author);
  assertSingleLineSignedField("target_hash", comment.target_hash);
  assertSingleLineSignedField("parent", parent);
  assertSingleLineSignedField("created_at", comment.created_at);
  assertSingleLineSignedField("nonce", comment.nonce);
  assertSingleLineSignedField("client", comment.client);

  const bodyHash = sha256Hex(comment.body);
  return [
    SIGNATURE_DOMAIN,
    comment.schema,
    comment.author,
    comment.target_hash,
    parent,
    bodyHash,
    comment.created_at,
    comment.nonce,
    comment.client,
  ].join("\n");
}

export function attachSignature(
  comment: Omit<CanonicalCommentV1, "signature">,
  signature: string,
): CanonicalCommentV1 {
  return { ...comment, signature };
}

function sortKeysDeep(value: unknown): unknown {
  if (value !== null && typeof value === "object") {
    const maybeToJson = (value as { toJSON?: unknown }).toJSON;
    if (typeof maybeToJson === "function") {
      return sortKeysDeep((maybeToJson as () => unknown).call(value));
    }
    if (Array.isArray(value)) {
      return value.map(sortKeysDeep);
    }
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      const entry = record[key];
      if (entry !== undefined) {
        sorted[key] = sortKeysDeep(entry);
      }
    }
    return sorted;
  }
  return value;
}

export function canonicalJson(comment: CanonicalCommentV1): string {
  return JSON.stringify(sortKeysDeep(comment));
}

const CONTENT_ADDRESSED_COMMENT_ID_RE = /^[a-f0-9]{64}$/;

/**
 * Deterministic content-addressed Comment ID: `sha256(canonicalJson(signedComment))`.
 * Prevents the server/indexer from assigning arbitrary IDs and lets any light client
 * or RISC Zero guest verify `commentId === sha256(canonicalJson(comment))` offline.
 * Legacy CUID comments remain 100% readable alongside new 64-char hex IDs.
 */
export function computeContentAddressedCommentId(comment: CanonicalCommentV1): string {
  return sha256Hex(canonicalJson(comment));
}

export function isContentAddressedCommentId(id: string): boolean {
  return CONTENT_ADDRESSED_COMMENT_ID_RE.test(id);
}

export function cidHashFromCid(cid: string): string {
  return sha256Hex(cid);
}
