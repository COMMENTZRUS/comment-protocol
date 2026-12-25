import { randomBytes } from "node:crypto";
import { canonicalJson as sdkCanonicalJson } from "@commentzrus/protocol-sdk";
import type { BodyFormat, CanonicalCommentV1, CommentTarget } from "./constants";
import { COMMENT_SCHEMA, PROTOCOL_NAME, SIGNATURE_DOMAIN } from "./constants";
import { normalizeTargetId, sha256Hex, targetHash } from "./target";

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
  title?: string | null;
  language?: string;
  app_context?: Record<string, unknown>;
};

export function buildUnsignedComment(input: BuildCommentInput): Omit<CanonicalCommentV1, "signature"> {
  const body = input.body.trim();
  const created_at = input.created_at ?? new Date().toISOString();
  const nonce = input.nonce ?? generateNonce();
  const normalizedTargetId = normalizeTargetId(input.target.type, input.target.id);
  const target_hash = targetHash(input.target.type, normalizedTargetId);
  return {
    protocol: PROTOCOL_NAME,
    schema: COMMENT_SCHEMA,
    author: input.author,
    target: {
      type: input.target.type,
      id: normalizedTargetId,
    },
    target_hash,
    parent: input.parent ?? null,
    body,
    body_format: input.body_format ?? "plain_text",
    created_at,
    nonce,
    client: input.client,
    ...(input.title !== undefined ? { title: input.title } : {}),
    ...(input.language ? { language: input.language } : {}),
    ...(input.app_context ? { app_context: input.app_context } : {}),
  };
}

export const UNSAFE_SINGLE_LINE_RE =
  /[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;

function assertSingleLineSignedField(name: string, value: string): void {
  if (UNSAFE_SINGLE_LINE_RE.test(value)) {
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

export function canonicalJson(comment: CanonicalCommentV1): string {
  return sdkCanonicalJson(comment);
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
