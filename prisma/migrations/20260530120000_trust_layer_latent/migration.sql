-- Latent trust layer: reputation, humanity tiers, multi-leaf Merkle batches (Phase 1 backend)

ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "humanityTier" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "protocolReputationScore" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "categoryReputation" JSONB;

CREATE TABLE IF NOT EXISTS "ProtocolBatch" (
    "id" TEXT NOT NULL,
    "appId" TEXT NOT NULL,
    "onChainBatchId" BIGINT NOT NULL,
    "merkleRoot" TEXT NOT NULL,
    "treeIdHash" TEXT NOT NULL,
    "manifestCid" TEXT NOT NULL,
    "manifestCidHash" TEXT NOT NULL,
    "leafCount" INTEGER NOT NULL,
    "commitTxSignature" TEXT,
    "solanaBatchPubkey" TEXT,
    "onChainSlot" BIGINT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ProtocolBatch_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "ProtocolBatch_appId_onChainBatchId_key" ON "ProtocolBatch"("appId", "onChainBatchId");
CREATE INDEX IF NOT EXISTS "ProtocolBatch_appId_idx" ON "ProtocolBatch"("appId");

ALTER TABLE "ProtocolComment" ADD COLUMN IF NOT EXISTS "protocolBatchId" TEXT;
ALTER TABLE "ProtocolComment" ADD COLUMN IF NOT EXISTS "onChainBatchId" BIGINT;
ALTER TABLE "ProtocolComment" ADD COLUMN IF NOT EXISTS "leafIndex" INTEGER;
ALTER TABLE "ProtocolComment" ADD COLUMN IF NOT EXISTS "leafHash" TEXT;
ALTER TABLE "ProtocolComment" ADD COLUMN IF NOT EXISTS "merkleRoot" TEXT;
ALTER TABLE "ProtocolComment" ADD COLUMN IF NOT EXISTS "merkleProof" JSONB;

CREATE INDEX IF NOT EXISTS "ProtocolComment_protocolBatchId_idx" ON "ProtocolComment"("protocolBatchId");

DO $$ BEGIN
  ALTER TABLE "ProtocolComment" ADD CONSTRAINT "ProtocolComment_protocolBatchId_fkey"
    FOREIGN KEY ("protocolBatchId") REFERENCES "ProtocolBatch"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;
