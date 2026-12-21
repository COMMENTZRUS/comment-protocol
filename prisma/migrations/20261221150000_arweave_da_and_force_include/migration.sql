-- Phase 1 & 2 Decentralization: Permanent Arweave DA columns + Solana Force-Include tracking
-- Fully idempotent & online-safe (all new columns are nullable or have defaults).

ALTER TABLE "ProtocolComment"
  ADD COLUMN IF NOT EXISTS "arweaveTxId" TEXT,
  ADD COLUMN IF NOT EXISTS "source" TEXT NOT NULL DEFAULT 'api',
  ADD COLUMN IF NOT EXISTS "forceIncludeTxSig" TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS "ProtocolComment_forceIncludeTxSig_key"
  ON "ProtocolComment"("forceIncludeTxSig");

ALTER TABLE "ProtocolBatch"
  ADD COLUMN IF NOT EXISTS "arweaveTxId" TEXT;

ALTER TABLE "ProtocolActionBatch"
  ADD COLUMN IF NOT EXISTS "arweaveTxId" TEXT;

ALTER TABLE "ProtocolCommentVote"
  ADD COLUMN IF NOT EXISTS "source" TEXT NOT NULL DEFAULT 'api',
  ADD COLUMN IF NOT EXISTS "forceIncludeTxSig" TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS "ProtocolCommentVote_forceIncludeTxSig_key"
  ON "ProtocolCommentVote"("forceIncludeTxSig");

ALTER TABLE "PrizePoolDistribution"
  ADD COLUMN IF NOT EXISTS "tallyArweaveTxId" TEXT,
  ADD COLUMN IF NOT EXISTS "proofCid" TEXT,
  ADD COLUMN IF NOT EXISTS "proofArweaveTxId" TEXT;

CREATE TABLE IF NOT EXISTS "ProtocolForceIncludeCursor" (
  "id" TEXT NOT NULL,
  "lastScannedTxSig" TEXT,
  "lastScannedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ProtocolForceIncludeCursor_pkey" PRIMARY KEY ("id")
);
