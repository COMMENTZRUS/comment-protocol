-- Option 3: Signed actions (votes, author deletes, moderation labels),
-- batched IPFS action bundles, and auditable daily Top-30 tally receipts.

ALTER TABLE "ProtocolComment"
  ADD COLUMN IF NOT EXISTS "authorDeletedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "deletePayloadJson" TEXT,
  ADD COLUMN IF NOT EXISTS "deleteSignature" TEXT,
  ADD COLUMN IF NOT EXISTS "deleteCommitmentStatus" TEXT,
  ADD COLUMN IF NOT EXISTS "deleteActionBatchId" TEXT;

CREATE TABLE IF NOT EXISTS "ProtocolActionBatch" (
  "id" TEXT NOT NULL,
  "appId" TEXT NOT NULL,
  "onChainBatchId" BIGINT NOT NULL,
  "merkleRoot" TEXT NOT NULL,
  "bundleCid" TEXT NOT NULL,
  "bundleCidHash" TEXT NOT NULL,
  "actionCount" INTEGER NOT NULL,
  "commitTxSignature" TEXT,
  "solanaBatchPubkey" TEXT,
  "onChainSlot" BIGINT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "ProtocolActionBatch_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "ProtocolActionBatch_appId_onChainBatchId_key"
  ON "ProtocolActionBatch"("appId", "onChainBatchId");

CREATE INDEX IF NOT EXISTS "ProtocolActionBatch_appId_createdAt_idx"
  ON "ProtocolActionBatch"("appId", "createdAt");

ALTER TABLE "ProtocolCommentVote"
  ADD COLUMN IF NOT EXISTS "value" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS "voterWallet" TEXT,
  ADD COLUMN IF NOT EXISTS "signedPayloadJson" TEXT,
  ADD COLUMN IF NOT EXISTS "signature" TEXT,
  ADD COLUMN IF NOT EXISTS "nonce" TEXT,
  ADD COLUMN IF NOT EXISTS "commitmentStatus" TEXT NOT NULL DEFAULT 'legacy',
  ADD COLUMN IF NOT EXISTS "actionBatchId" TEXT,
  ADD COLUMN IF NOT EXISTS "leafIndex" INTEGER,
  ADD COLUMN IF NOT EXISTS "leafHash" TEXT,
  ADD COLUMN IF NOT EXISTS "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

CREATE INDEX IF NOT EXISTS "ProtocolCommentVote_commitmentStatus_idx"
  ON "ProtocolCommentVote"("commitmentStatus");

CREATE INDEX IF NOT EXISTS "ProtocolCommentVote_actionBatchId_idx"
  ON "ProtocolCommentVote"("actionBatchId");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'ProtocolCommentVote_actionBatchId_fkey'
  ) THEN
    ALTER TABLE "ProtocolCommentVote"
      ADD CONSTRAINT "ProtocolCommentVote_actionBatchId_fkey"
      FOREIGN KEY ("actionBatchId") REFERENCES "ProtocolActionBatch"("id")
      ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

ALTER TABLE "ProtocolModerationAction"
  ADD COLUMN IF NOT EXISTS "moderatorWallet" TEXT,
  ADD COLUMN IF NOT EXISTS "signedPayloadJson" TEXT,
  ADD COLUMN IF NOT EXISTS "signature" TEXT,
  ADD COLUMN IF NOT EXISTS "commitmentStatus" TEXT NOT NULL DEFAULT 'legacy',
  ADD COLUMN IF NOT EXISTS "actionBatchId" TEXT,
  ADD COLUMN IF NOT EXISTS "leafIndex" INTEGER,
  ADD COLUMN IF NOT EXISTS "leafHash" TEXT;

CREATE INDEX IF NOT EXISTS "ProtocolModerationAction_commitmentStatus_idx"
  ON "ProtocolModerationAction"("commitmentStatus");

CREATE INDEX IF NOT EXISTS "ProtocolModerationAction_actionBatchId_idx"
  ON "ProtocolModerationAction"("actionBatchId");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'ProtocolModerationAction_actionBatchId_fkey'
  ) THEN
    ALTER TABLE "ProtocolModerationAction"
      ADD CONSTRAINT "ProtocolModerationAction_actionBatchId_fkey"
      FOREIGN KEY ("actionBatchId") REFERENCES "ProtocolActionBatch"("id")
      ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS "ProtocolComment_deleteCommitmentStatus_idx"
  ON "ProtocolComment"("deleteCommitmentStatus");

CREATE INDEX IF NOT EXISTS "ProtocolActionBatch_createdAt_idx"
  ON "ProtocolActionBatch"("createdAt");

UPDATE "ProtocolCommentVote"
  SET "value" = -1
  WHERE "voteType" = 'down' AND "value" = 1;

ALTER TABLE "PrizePoolDistribution"
  ADD COLUMN IF NOT EXISTS "dailyVoteRoot" TEXT,
  ADD COLUMN IF NOT EXISTS "tallyReceiptCid" TEXT,
  ADD COLUMN IF NOT EXISTS "tallyTxSignature" TEXT;
