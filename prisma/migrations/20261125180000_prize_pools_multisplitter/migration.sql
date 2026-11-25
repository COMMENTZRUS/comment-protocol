-- Add Ethereum wallet & payout preference columns to User
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "ethWalletAddress" TEXT;
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "preferredPayoutChain" TEXT NOT NULL DEFAULT 'solana';

CREATE UNIQUE INDEX IF NOT EXISTS "User_ethWalletAddress_key" ON "User"("ethWalletAddress");
CREATE INDEX IF NOT EXISTS "User_ethWalletAddress_idx" ON "User"("ethWalletAddress");

-- Unified multi-chain USDC prize pool for any domain or discussion topic
CREATE TABLE IF NOT EXISTS "PrizePool" (
    "id" TEXT NOT NULL,
    "topicType" TEXT NOT NULL,
    "topicKey" TEXT NOT NULL,
    "label" TEXT NOT NULL DEFAULT '',
    "dailyDistributionBps" INTEGER NOT NULL DEFAULT 100,
    "topN" INTEGER NOT NULL DEFAULT 30,
    "solanaSplitterPda" TEXT,
    "solanaReserveAddress" TEXT,
    "solanaBalanceMicroUsdc" BIGINT NOT NULL DEFAULT 0,
    "ethSplitterAddress" TEXT,
    "ethVaultAddress" TEXT,
    "ethBalanceMicroUsdc" BIGINT NOT NULL DEFAULT 0,
    "totalDonatedMicroUsdc" BIGINT NOT NULL DEFAULT 0,
    "totalDistributedMicroUsdc" BIGINT NOT NULL DEFAULT 0,
    "lastDistributedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PrizePool_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "PrizePool_topicType_topicKey_key" ON "PrizePool"("topicType", "topicKey");
CREATE INDEX IF NOT EXISTS "PrizePool_topicType_idx" ON "PrizePool"("topicType");

-- Verified USDC donations (Solana SPL or Ethereum ERC-20)
CREATE TABLE IF NOT EXISTS "PrizePoolDonation" (
    "id" TEXT NOT NULL,
    "poolId" TEXT NOT NULL,
    "userId" TEXT,
    "chain" TEXT NOT NULL,
    "donorAddress" TEXT NOT NULL,
    "amountMicroUsdc" BIGINT NOT NULL,
    "txHash" TEXT NOT NULL,
    "verifiedOnChain" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PrizePoolDonation_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "PrizePoolDonation_txHash_key" ON "PrizePoolDonation"("txHash");
CREATE INDEX IF NOT EXISTS "PrizePoolDonation_poolId_createdAt_idx" ON "PrizePoolDonation"("poolId", "createdAt");
CREATE INDEX IF NOT EXISTS "PrizePoolDonation_userId_idx" ON "PrizePoolDonation"("userId");

-- Daily 1% distribution epoch logs
CREATE TABLE IF NOT EXISTS "PrizePoolDistribution" (
    "id" TEXT NOT NULL,
    "poolId" TEXT NOT NULL,
    "epochDate" TEXT NOT NULL,
    "poolBalanceMicroUsdc" BIGINT NOT NULL,
    "distributedMicroUsdc" BIGINT NOT NULL,
    "solanaDripMicroUsdc" BIGINT NOT NULL DEFAULT 0,
    "ethDripMicroUsdc" BIGINT NOT NULL DEFAULT 0,
    "recipientCount" INTEGER NOT NULL,
    "solanaTxSig" TEXT,
    "ethTxHash" TEXT,
    "status" TEXT NOT NULL DEFAULT 'completed',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PrizePoolDistribution_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "PrizePoolDistribution_poolId_epochDate_key" ON "PrizePoolDistribution"("poolId", "epochDate");
CREATE INDEX IF NOT EXISTS "PrizePoolDistribution_poolId_createdAt_idx" ON "PrizePoolDistribution"("poolId", "createdAt");

-- Individual Top-30 commenter earnings per daily epoch
CREATE TABLE IF NOT EXISTS "PrizePoolEarning" (
    "id" TEXT NOT NULL,
    "distributionId" TEXT NOT NULL,
    "poolId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "rank" INTEGER NOT NULL,
    "scoreWeight" INTEGER NOT NULL,
    "amountMicroUsdc" BIGINT NOT NULL,
    "payoutChain" TEXT NOT NULL DEFAULT 'solana',
    "payoutAddress" TEXT,
    "status" TEXT NOT NULL DEFAULT 'accrued',
    "claimTxHash" TEXT,
    "claimedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PrizePoolEarning_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "PrizePoolEarning_distributionId_userId_key" ON "PrizePoolEarning"("distributionId", "userId");
CREATE INDEX IF NOT EXISTS "PrizePoolEarning_userId_status_idx" ON "PrizePoolEarning"("userId", "status");
CREATE INDEX IF NOT EXISTS "PrizePoolEarning_poolId_userId_idx" ON "PrizePoolEarning"("poolId", "userId");

-- Foreign keys (guarded for idempotency)
DO $$ BEGIN
  ALTER TABLE "PrizePoolDonation" ADD CONSTRAINT "PrizePoolDonation_poolId_fkey" FOREIGN KEY ("poolId") REFERENCES "PrizePool"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "PrizePoolDonation" ADD CONSTRAINT "PrizePoolDonation_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "PrizePoolDistribution" ADD CONSTRAINT "PrizePoolDistribution_poolId_fkey" FOREIGN KEY ("poolId") REFERENCES "PrizePool"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "PrizePoolEarning" ADD CONSTRAINT "PrizePoolEarning_distributionId_fkey" FOREIGN KEY ("distributionId") REFERENCES "PrizePoolDistribution"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "PrizePoolEarning" ADD CONSTRAINT "PrizePoolEarning_poolId_fkey" FOREIGN KEY ("poolId") REFERENCES "PrizePool"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "PrizePoolEarning" ADD CONSTRAINT "PrizePoolEarning_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
