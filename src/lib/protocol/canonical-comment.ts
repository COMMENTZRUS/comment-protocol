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

export function buildSignatureMessage(
  comment: Omit<CanonicalCommentV1, "signature">,
): string {
  const bodyHash = sha256Hex(comment.body);
  return [
    SIGNATURE_DOMAIN,
    comment.schema,
    comment.author,
    comment.target_hash,
    comment.parent ?? "",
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
  return JSON.stringify(comment, Object.keys(comment).sort());
}

export function cidHashFromCid(cid: string): string {
  return sha256Hex(cid);
}
