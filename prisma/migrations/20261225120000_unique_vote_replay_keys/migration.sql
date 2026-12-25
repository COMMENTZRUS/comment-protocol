-- Audit remediation (H-4): Enforce database-level uniqueness on signed vote replay keys
-- (`signature` and `(voterWallet, nonce)`). PostgreSQL treats NULLs as distinct in unique
-- indexes, so legacy unsigned votes (`signature IS NULL`) remain unaffected.
-- Deduplicates any hypothetical historical non-null duplicates before creating unique indexes.

UPDATE "ProtocolCommentVote" v
SET "signature" = NULL
WHERE v."signature" IS NOT NULL
  AND v."id" NOT IN (
    SELECT DISTINCT ON ("signature") "id"
    FROM "ProtocolCommentVote"
    WHERE "signature" IS NOT NULL
    ORDER BY "signature", "createdAt" ASC, "id" ASC
  );

UPDATE "ProtocolCommentVote" v
SET "nonce" = NULL
WHERE v."voterWallet" IS NOT NULL
  AND v."nonce" IS NOT NULL
  AND v."id" NOT IN (
    SELECT DISTINCT ON ("voterWallet", "nonce") "id"
    FROM "ProtocolCommentVote"
    WHERE "voterWallet" IS NOT NULL AND "nonce" IS NOT NULL
    ORDER BY "voterWallet", "nonce", "createdAt" ASC, "id" ASC
  );

DROP INDEX IF EXISTS "ProtocolCommentVote_signature_idx";
DROP INDEX IF EXISTS "ProtocolCommentVote_voterWallet_nonce_idx";

CREATE UNIQUE INDEX IF NOT EXISTS "ProtocolCommentVote_signature_key"
  ON "ProtocolCommentVote"("signature");

CREATE UNIQUE INDEX IF NOT EXISTS "ProtocolCommentVote_voterWallet_nonce_key"
  ON "ProtocolCommentVote"("voterWallet", "nonce");
