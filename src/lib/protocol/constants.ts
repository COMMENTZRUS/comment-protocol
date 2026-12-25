export const PROTOCOL_NAME = "comment-protocol";
export const COMMENT_SCHEMA = "comment.v1";
export const SIGNATURE_DOMAIN = "COMMENT_PROTOCOL_COMMENT_V1";
export const MAX_BODY_LENGTH = 4000;
export const MAX_COMMENT_JSON_BYTES = 16 * 1024;

export type CommentTargetType =
  | "url"
  | "domain"
  | "solana_account"
  | "token_mint"
  | "nft_mint"
  | "transaction"
  | "dao_proposal"
  | "app_thread";

export type CommentTarget = {
  type: CommentTargetType;
  id: string;
};

export type BodyFormat = "plain_text" | "markdown" | "limited_markdown";

export type CanonicalCommentV1 = {
  protocol: typeof PROTOCOL_NAME;
  schema: typeof COMMENT_SCHEMA;
  author: string;
  target: CommentTarget;
  target_hash: string;
  parent: string | null;
  body: string;
  body_format: BodyFormat;
  created_at: string;
  nonce: string;
  client: string;
  signature: string;
  title?: string | null;
  language?: string;
  app_context?: Record<string, unknown>;
  /** Optional — defaults to human. Agent comments require agent_did. */
  comment_kind?: "human" | "agent";
  agent_did?: string;
};
