-- Security hardening indexes: replay protection, query performance, and active stake uniqueness

CREATE UNIQUE INDEX IF NOT EXISTS "ProtocolComment_signature_key"
  ON "ProtocolComment"("signature");

CREATE UNIQUE INDEX IF NOT EXISTS "ProtocolComment_authorWallet_nonce_key"
  ON "ProtocolComment"("authorWallet", "nonce");

CREATE INDEX IF NOT EXISTS "Comment_userId_createdAt_idx"
  ON "Comment"("userId", "createdAt");

CREATE INDEX IF NOT EXISTS "Meme_userId_idx"
  ON "Meme"("userId");

CREATE UNIQUE INDEX IF NOT EXISTS "ProtocolStakedClaim_commentId_active_key"
  ON "ProtocolStakedClaim"("commentId")
  WHERE "status" = 'active';
