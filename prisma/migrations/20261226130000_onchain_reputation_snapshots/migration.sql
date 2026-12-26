-- Daily On-Chain Reputation Snapshot Merkle Root & Leaf Proofs
-- plus PrizePoolDistribution reputation snapshot binding columns.
-- Fully idempotent & safe for live Neon PostgreSQL deployments.

-- AlterTable: PrizePoolDistribution
ALTER TABLE "PrizePoolDistribution"
  ADD COLUMN IF NOT EXISTS "reputationSnapshotId" TEXT,
  ADD COLUMN IF NOT EXISTS "reputationRoot" TEXT;

-- CreateTable: ReputationSnapshot
CREATE TABLE IF NOT EXISTS "ReputationSnapshot" (
    "id" TEXT NOT NULL,
    "epochDate" TEXT NOT NULL,
    "epochYyyymmdd" INTEGER NOT NULL,
    "reputationRoot" TEXT NOT NULL,
    "leafCount" INTEGER NOT NULL,
    "totalKarma" BIGINT NOT NULL DEFAULT 0,
    "totalReputationMicroUsdc" BIGINT NOT NULL DEFAULT 0,
    "manifestCid" TEXT,
    "manifestCidHash" TEXT,
    "arweaveTxId" TEXT,
    "solanaTxSig" TEXT,
    "solanaSlot" BIGINT,
    "onChainSnapshotPda" TEXT,
    "status" TEXT NOT NULL DEFAULT 'anchored',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ReputationSnapshot_pkey" PRIMARY KEY ("id")
);

-- CreateIndex: ReputationSnapshot
CREATE UNIQUE INDEX IF NOT EXISTS "ReputationSnapshot_epochDate_key"
  ON "ReputationSnapshot"("epochDate");

CREATE INDEX IF NOT EXISTS "ReputationSnapshot_epochYyyymmdd_idx"
  ON "ReputationSnapshot"("epochYyyymmdd");

CREATE INDEX IF NOT EXISTS "ReputationSnapshot_createdAt_idx"
  ON "ReputationSnapshot"("createdAt");

-- CreateTable: ReputationSnapshotEntry
CREATE TABLE IF NOT EXISTS "ReputationSnapshotEntry" (
    "id" TEXT NOT NULL,
    "snapshotId" TEXT NOT NULL,
    "leafIndex" INTEGER NOT NULL,
    "walletAddress" TEXT NOT NULL,
    "ethWalletAddress" TEXT,
    "userId" TEXT,
    "username" TEXT,
    "karma" BIGINT NOT NULL,
    "protocolReputationScore" INTEGER NOT NULL,
    "reputationMicroUsdc" BIGINT NOT NULL,
    "commentCount" INTEGER NOT NULL,
    "upvotesReceived" INTEGER NOT NULL,
    "downvotesReceived" INTEGER NOT NULL,
    "streakDays" INTEGER NOT NULL,
    "flags" INTEGER NOT NULL,
    "humanityVerified" BOOLEAN NOT NULL,
    "gitcoinVerified" BOOLEAN NOT NULL,
    "og69Verified" BOOLEAN NOT NULL,
    "pohEligible" BOOLEAN NOT NULL,
    "leafHex" TEXT NOT NULL,
    "leafHash" TEXT NOT NULL,
    "merkleProof" JSONB NOT NULL,
    "syncedToPdaTxSig" TEXT,
    "syncedAt" TIMESTAMP(3),

    CONSTRAINT "ReputationSnapshotEntry_pkey" PRIMARY KEY ("id")
);

-- CreateIndex: ReputationSnapshotEntry
CREATE UNIQUE INDEX IF NOT EXISTS "ReputationSnapshotEntry_snapshotId_walletAddress_key"
  ON "ReputationSnapshotEntry"("snapshotId", "walletAddress");

CREATE UNIQUE INDEX IF NOT EXISTS "ReputationSnapshotEntry_snapshotId_leafIndex_key"
  ON "ReputationSnapshotEntry"("snapshotId", "leafIndex");

CREATE INDEX IF NOT EXISTS "ReputationSnapshotEntry_walletAddress_idx"
  ON "ReputationSnapshotEntry"("walletAddress");

CREATE INDEX IF NOT EXISTS "ReputationSnapshotEntry_userId_idx"
  ON "ReputationSnapshotEntry"("userId");

-- AddForeignKey: ReputationSnapshotEntry -> ReputationSnapshot
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'ReputationSnapshotEntry_snapshotId_fkey'
  ) THEN
    ALTER TABLE "ReputationSnapshotEntry"
      ADD CONSTRAINT "ReputationSnapshotEntry_snapshotId_fkey"
      FOREIGN KEY ("snapshotId") REFERENCES "ReputationSnapshot"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
