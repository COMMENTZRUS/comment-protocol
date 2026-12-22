-- Audit remediation: persist signedCreatedAt on ProtocolComment & ProtocolCommentVote,
-- replace unique forceIncludeTxSig indexes with non-unique indexes for multi-memo Solana txs,
-- and add lookup indexes on ProtocolCommentVote(signature) and (voterWallet, nonce).
-- Fully idempotent & online-safe.

ALTER TABLE "ProtocolComment"
  ADD COLUMN IF NOT EXISTS "signedCreatedAt" TEXT;

DROP INDEX IF EXISTS "ProtocolComment_forceIncludeTxSig_key";

CREATE INDEX IF NOT EXISTS "ProtocolComment_forceIncludeTxSig_idx"
  ON "ProtocolComment"("forceIncludeTxSig");

ALTER TABLE "ProtocolCommentVote"
  ADD COLUMN IF NOT EXISTS "signedCreatedAt" TEXT;

DROP INDEX IF EXISTS "ProtocolCommentVote_forceIncludeTxSig_key";

CREATE INDEX IF NOT EXISTS "ProtocolCommentVote_forceIncludeTxSig_idx"
  ON "ProtocolCommentVote"("forceIncludeTxSig");

CREATE INDEX IF NOT EXISTS "ProtocolCommentVote_signature_idx"
  ON "ProtocolCommentVote"("signature");

CREATE INDEX IF NOT EXISTS "ProtocolCommentVote_voterWallet_nonce_idx"
  ON "ProtocolCommentVote"("voterWallet", "nonce");
