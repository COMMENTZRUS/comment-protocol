-- v4 Audit Remediation: Schema columns, ExtensionAuthCode, hot indexes, redundant index cleanup,
-- prod FK/index drift reconciliation, non-negative CHECK constraints, and ethWalletAddress normalization.
-- Fully idempotent & safe for zero-downtime deployment on live Neon PostgreSQL.

-- ============================================================================
-- 1. New columns (all nullable or defaulted for zero-downtime ALTER TABLE)
-- ============================================================================

ALTER TABLE "User"
  ADD COLUMN IF NOT EXISTS "extSessionVersion" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "emailVerifiedAt" TIMESTAMP(3);

ALTER TABLE "ProtocolComment"
  ADD COLUMN IF NOT EXISTS "committingAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "targetDomain" TEXT,
  ADD COLUMN IF NOT EXISTS "isDelegatedSigner" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "ProtocolCommentVote"
  ADD COLUMN IF NOT EXISTS "committingAt" TIMESTAMP(3);

ALTER TABLE "ProtocolModerationAction"
  ADD COLUMN IF NOT EXISTS "committingAt" TIMESTAMP(3);

-- ============================================================================
-- 2. New table: ExtensionAuthCode (C-V4-03 two-step Ed25519 PoP code exchange)
-- ============================================================================

CREATE TABLE IF NOT EXISTS "ExtensionAuthCode" (
  "codeHash"  TEXT NOT NULL,
  "userId"    TEXT NOT NULL,
  "extPubkey" TEXT NOT NULL,
  "state"     TEXT NOT NULL,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "usedAt"    TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "ExtensionAuthCode_pkey" PRIMARY KEY ("codeHash")
);

CREATE INDEX IF NOT EXISTS "ExtensionAuthCode_userId_idx"
  ON "ExtensionAuthCode"("userId");

CREATE INDEX IF NOT EXISTS "ExtensionAuthCode_expiresAt_idx"
  ON "ExtensionAuthCode"("expiresAt");

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'ExtensionAuthCode_userId_fkey'
  ) THEN
    ALTER TABLE "ExtensionAuthCode"
      ADD CONSTRAINT "ExtensionAuthCode_userId_fkey"
      FOREIGN KEY ("userId") REFERENCES "User"("id")
      ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- ============================================================================
-- 3. One-time ethWalletAddress lowercase normalization (L-V4-10)
-- ============================================================================

UPDATE "User" u
SET "ethWalletAddress" = LOWER(u."ethWalletAddress")
WHERE u."ethWalletAddress" IS NOT NULL
  AND u."ethWalletAddress" <> LOWER(u."ethWalletAddress")
  AND NOT EXISTS (
    SELECT 1 FROM "User" existing
    WHERE existing."id" <> u."id"
      AND LOWER(existing."ethWalletAddress") = LOWER(u."ethWalletAddress")
  );

-- ============================================================================
-- 4. Unique indexes & replay-protection constraints (L-V4-06, C-V4-01, H-V4-31)
-- ============================================================================

-- Deduplicate any hypothetical legacy duplicate/empty moderation signatures before adding unique index.
UPDATE "ProtocolModerationAction"
SET "signature" = NULL
WHERE "signature" = '';

UPDATE "ProtocolModerationAction" m
SET "signature" = NULL
WHERE m."signature" IS NOT NULL
  AND m."id" NOT IN (
    SELECT DISTINCT ON ("signature") "id"
    FROM "ProtocolModerationAction"
    WHERE "signature" IS NOT NULL
    ORDER BY "signature", "createdAt" ASC, "id" ASC
  );

CREATE UNIQUE INDEX IF NOT EXISTS "ProtocolModerationAction_signature_key"
  ON "ProtocolModerationAction"("signature");

-- Normalize empty payoutTxHash strings to NULL before enforcing uniqueness.
UPDATE "UserWithdrawalRequest"
SET "payoutTxHash" = NULL
WHERE "payoutTxHash" = '';

CREATE UNIQUE INDEX IF NOT EXISTS "UserWithdrawalRequest_payoutTxHash_key"
  ON "UserWithdrawalRequest"("payoutTxHash");

-- Reconcile partial unique index on active staked claims (safe against migration lexical order).
CREATE UNIQUE INDEX IF NOT EXISTS "ProtocolStakedClaim_commentId_active_key"
  ON "ProtocolStakedClaim"("commentId")
  WHERE "status" = 'active';

-- Functional index for case-insensitive User.email lookups (H-V4-08, H-V4-30).
CREATE INDEX IF NOT EXISTS "User_email_lower_idx"
  ON "User"(LOWER("email"))
  WHERE "email" IS NOT NULL;

-- ============================================================================
-- 5. Reconcile 4 missing prod indexes from 20260529_comment_protocol_mvp (C-V4-13)
-- ============================================================================

CREATE INDEX IF NOT EXISTS "ProtocolComment_authorWallet_idx"
  ON "ProtocolComment"("authorWallet");

CREATE INDEX IF NOT EXISTS "ProtocolComment_parentId_idx"
  ON "ProtocolComment"("parentId");

CREATE INDEX IF NOT EXISTS "ProtocolCommentVote_commentId_idx"
  ON "ProtocolCommentVote"("commentId");

CREATE INDEX IF NOT EXISTS "ProtocolIpfsBlob_cidHash_idx"
  ON "ProtocolIpfsBlob"("cidHash");

-- ============================================================================
-- 6. Add missing hot indexes & reverse-drift indexes (H-V4-30)
-- ============================================================================

CREATE INDEX IF NOT EXISTS "ProtocolComment_userId_createdAt_idx"
  ON "ProtocolComment"("userId", "createdAt");

CREATE INDEX IF NOT EXISTS "ProtocolComment_appId_targetHash_hidden_createdAt_idx"
  ON "ProtocolComment"("appId", "targetHash", "hidden", "createdAt");

CREATE INDEX IF NOT EXISTS "ProtocolComment_commitmentStatus_createdAt_idx"
  ON "ProtocolComment"("commitmentStatus", "createdAt");

CREATE INDEX IF NOT EXISTS "ProtocolComment_targetDomain_idx"
  ON "ProtocolComment"("targetDomain");

CREATE INDEX IF NOT EXISTS "ProtocolComment_deleteActionBatchId_idx"
  ON "ProtocolComment"("deleteActionBatchId");

CREATE INDEX IF NOT EXISTS "ProtocolComment_deleteCommitmentStatus_idx"
  ON "ProtocolComment"("deleteCommitmentStatus");

CREATE INDEX IF NOT EXISTS "ProtocolActionBatch_createdAt_idx"
  ON "ProtocolActionBatch"("createdAt");

CREATE INDEX IF NOT EXISTS "ProtocolCommentTip_fromUserId_idx"
  ON "ProtocolCommentTip"("fromUserId");

CREATE INDEX IF NOT EXISTS "PrizePoolEarning_claimTxHash_idx"
  ON "PrizePoolEarning"("claimTxHash");

CREATE INDEX IF NOT EXISTS "PrizePoolEarning_poolId_status_idx"
  ON "PrizePoolEarning"("poolId", "status");

CREATE INDEX IF NOT EXISTS "PrizePool_solanaSplitterPda_idx"
  ON "PrizePool"("solanaSplitterPda");

CREATE INDEX IF NOT EXISTS "PrizePoolDistribution_reputationSnapshotId_idx"
  ON "PrizePoolDistribution"("reputationSnapshotId");

CREATE INDEX IF NOT EXISTS "ProtocolStakedClaim_userId_status_idx"
  ON "ProtocolStakedClaim"("userId", "status");

CREATE INDEX IF NOT EXISTS "ProtocolBatch_createdAt_idx"
  ON "ProtocolBatch"("createdAt");

CREATE INDEX IF NOT EXISTS "Comment_pageUrl_idx"
  ON "Comment"("pageUrl");

CREATE INDEX IF NOT EXISTS "Meme_score_createdAt_idx"
  ON "Meme"("score", "createdAt");

CREATE INDEX IF NOT EXISTS "UserWithdrawalRequest_status_createdAt_idx"
  ON "UserWithdrawalRequest"("status", "createdAt");

-- ============================================================================
-- 7. Drop redundant duplicate indexes (M-V4-38)
-- ============================================================================

DROP INDEX IF EXISTS "User_username_idx";
DROP INDEX IF EXISTS "User_walletAddress_idx";
DROP INDEX IF EXISTS "User_ethWalletAddress_idx";
DROP INDEX IF EXISTS "Domain_hostname_idx";
DROP INDEX IF EXISTS "MapPlace_placeKey_idx";
DROP INDEX IF EXISTS "StarObject_simbadOid_idx";
DROP INDEX IF EXISTS "KalshiMarket_ticker_idx";
DROP INDEX IF EXISTS "ChainTransaction_chainId_txHash_idx";
DROP INDEX IF EXISTS "Comment_domainId_idx";
DROP INDEX IF EXISTS "ProtocolThreadGate_appId_idx";
DROP INDEX IF EXISTS "ProtocolBatch_appId_idx";
DROP INDEX IF EXISTS "PrizePool_topicType_idx";

-- ============================================================================
-- 8. Non-negative CHECK constraints (NOT VALID for zero-lock online safety)
-- ============================================================================

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'PrizePool_solanaBalanceMicroUsdc_nonneg'
  ) THEN
    ALTER TABLE "PrizePool"
      ADD CONSTRAINT "PrizePool_solanaBalanceMicroUsdc_nonneg"
      CHECK ("solanaBalanceMicroUsdc" >= 0) NOT VALID;
  END IF;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'PrizePool_ethBalanceMicroUsdc_nonneg'
  ) THEN
    ALTER TABLE "PrizePool"
      ADD CONSTRAINT "PrizePool_ethBalanceMicroUsdc_nonneg"
      CHECK ("ethBalanceMicroUsdc" >= 0) NOT VALID;
  END IF;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'PrizePoolEarning_collectedMicroUsdc_nonneg'
  ) THEN
    ALTER TABLE "PrizePoolEarning"
      ADD CONSTRAINT "PrizePoolEarning_collectedMicroUsdc_nonneg"
      CHECK ("collectedMicroUsdc" >= 0) NOT VALID;
  END IF;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- ============================================================================
-- 9. Reconcile 5 missing prod FKs + add missing FKs (orphan-guarded, NOT VALID)
-- ============================================================================

-- Ensure every referenced appId across protocol tables exists in ProtocolApp.
INSERT INTO "ProtocolApp" ("id", "name")
SELECT DISTINCT src."appId", src."appId"
FROM (
  SELECT "appId" FROM "ProtocolComment"
  UNION SELECT "appId" FROM "ProtocolThreadGate"
  UNION SELECT "appId" FROM "ProtocolModeratorPool"
  UNION SELECT "appId" FROM "ProtocolModerationLens"
  UNION SELECT "appId" FROM "ProtocolBatch"
  UNION SELECT "appId" FROM "ProtocolActionBatch"
  UNION SELECT "appId" FROM "ProtocolCommunityNote"
  UNION SELECT "appId" FROM "ProtocolBridgeMapping"
  UNION SELECT "appId" FROM "PoolExternalRanking"
) AS src
WHERE src."appId" IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM "ProtocolApp" a WHERE a."id" = src."appId")
ON CONFLICT ("id") DO NOTHING;

-- Guard nullable references against dangling orphans before attaching NOT VALID FKs.
UPDATE "ProtocolComment" c
SET "userId" = NULL
WHERE c."userId" IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM "User" u WHERE u."id" = c."userId");

UPDATE "ProtocolComment" c
SET "parentId" = NULL
WHERE c."parentId" IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM "ProtocolComment" p WHERE p."id" = c."parentId");

UPDATE "ProtocolComment" c
SET "deleteActionBatchId" = NULL
WHERE c."deleteActionBatchId" IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM "ProtocolActionBatch" b WHERE b."id" = c."deleteActionBatchId");

UPDATE "PrizePoolDistribution" d
SET "reputationSnapshotId" = NULL
WHERE d."reputationSnapshotId" IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM "ReputationSnapshot" s WHERE s."id" = d."reputationSnapshotId");

UPDATE "ReputationSnapshotEntry" e
SET "userId" = NULL
WHERE e."userId" IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM "User" u WHERE u."id" = e."userId");

-- 9a. 5 missing prod FKs from 20260529_comment_protocol_mvp (C-V4-13)
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ProtocolComment_appId_fkey') THEN
    ALTER TABLE "ProtocolComment"
      ADD CONSTRAINT "ProtocolComment_appId_fkey"
      FOREIGN KEY ("appId") REFERENCES "ProtocolApp"("id")
      ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
  END IF;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ProtocolComment_userId_fkey') THEN
    ALTER TABLE "ProtocolComment"
      ADD CONSTRAINT "ProtocolComment_userId_fkey"
      FOREIGN KEY ("userId") REFERENCES "User"("id")
      ON DELETE SET NULL ON UPDATE CASCADE NOT VALID;
  END IF;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ProtocolComment_parentId_fkey') THEN
    ALTER TABLE "ProtocolComment"
      ADD CONSTRAINT "ProtocolComment_parentId_fkey"
      FOREIGN KEY ("parentId") REFERENCES "ProtocolComment"("id")
      ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
  END IF;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ProtocolCommentVote_userId_fkey') THEN
    ALTER TABLE "ProtocolCommentVote"
      ADD CONSTRAINT "ProtocolCommentVote_userId_fkey"
      FOREIGN KEY ("userId") REFERENCES "User"("id")
      ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
  END IF;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ProtocolCommentVote_commentId_fkey') THEN
    ALTER TABLE "ProtocolCommentVote"
      ADD CONSTRAINT "ProtocolCommentVote_commentId_fkey"
      FOREIGN KEY ("commentId") REFERENCES "ProtocolComment"("id")
      ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
  END IF;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- 9b. Missing FKs (M-V4-38)
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ProtocolComment_deleteActionBatchId_fkey') THEN
    ALTER TABLE "ProtocolComment"
      ADD CONSTRAINT "ProtocolComment_deleteActionBatchId_fkey"
      FOREIGN KEY ("deleteActionBatchId") REFERENCES "ProtocolActionBatch"("id")
      ON DELETE SET NULL ON UPDATE CASCADE NOT VALID;
  END IF;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ProtocolAppeal_commentId_fkey') THEN
    ALTER TABLE "ProtocolAppeal"
      ADD CONSTRAINT "ProtocolAppeal_commentId_fkey"
      FOREIGN KEY ("commentId") REFERENCES "ProtocolComment"("id")
      ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
  END IF;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'PrizePoolDistribution_reputationSnapshotId_fkey') THEN
    ALTER TABLE "PrizePoolDistribution"
      ADD CONSTRAINT "PrizePoolDistribution_reputationSnapshotId_fkey"
      FOREIGN KEY ("reputationSnapshotId") REFERENCES "ReputationSnapshot"("id")
      ON DELETE SET NULL ON UPDATE CASCADE NOT VALID;
  END IF;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ReputationSnapshotEntry_userId_fkey') THEN
    ALTER TABLE "ReputationSnapshotEntry"
      ADD CONSTRAINT "ReputationSnapshotEntry_userId_fkey"
      FOREIGN KEY ("userId") REFERENCES "User"("id")
      ON DELETE SET NULL ON UPDATE CASCADE NOT VALID;
  END IF;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- 9c. Missing appId FKs across 8 protocol tables (M-V4-38)
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ProtocolThreadGate_appId_fkey') THEN
    ALTER TABLE "ProtocolThreadGate"
      ADD CONSTRAINT "ProtocolThreadGate_appId_fkey"
      FOREIGN KEY ("appId") REFERENCES "ProtocolApp"("id")
      ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
  END IF;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ProtocolModeratorPool_appId_fkey') THEN
    ALTER TABLE "ProtocolModeratorPool"
      ADD CONSTRAINT "ProtocolModeratorPool_appId_fkey"
      FOREIGN KEY ("appId") REFERENCES "ProtocolApp"("id")
      ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
  END IF;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ProtocolModerationLens_appId_fkey') THEN
    ALTER TABLE "ProtocolModerationLens"
      ADD CONSTRAINT "ProtocolModerationLens_appId_fkey"
      FOREIGN KEY ("appId") REFERENCES "ProtocolApp"("id")
      ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
  END IF;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ProtocolBatch_appId_fkey') THEN
    ALTER TABLE "ProtocolBatch"
      ADD CONSTRAINT "ProtocolBatch_appId_fkey"
      FOREIGN KEY ("appId") REFERENCES "ProtocolApp"("id")
      ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
  END IF;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ProtocolActionBatch_appId_fkey') THEN
    ALTER TABLE "ProtocolActionBatch"
      ADD CONSTRAINT "ProtocolActionBatch_appId_fkey"
      FOREIGN KEY ("appId") REFERENCES "ProtocolApp"("id")
      ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
  END IF;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ProtocolCommunityNote_appId_fkey') THEN
    ALTER TABLE "ProtocolCommunityNote"
      ADD CONSTRAINT "ProtocolCommunityNote_appId_fkey"
      FOREIGN KEY ("appId") REFERENCES "ProtocolApp"("id")
      ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
  END IF;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ProtocolBridgeMapping_appId_fkey') THEN
    ALTER TABLE "ProtocolBridgeMapping"
      ADD CONSTRAINT "ProtocolBridgeMapping_appId_fkey"
      FOREIGN KEY ("appId") REFERENCES "ProtocolApp"("id")
      ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
  END IF;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'PoolExternalRanking_appId_fkey') THEN
    ALTER TABLE "PoolExternalRanking"
      ADD CONSTRAINT "PoolExternalRanking_appId_fkey"
      FOREIGN KEY ("appId") REFERENCES "ProtocolApp"("id")
      ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
  END IF;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
