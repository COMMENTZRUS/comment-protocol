-- Prize Pools & Financial Ledger Security Hardening Migration (PB-01, PB-12, PB-15, PB-16)
-- Idempotent PostgreSQL migration: safe to re-run without errors.

-- 1. Canonicalize any legacy mixed-case Ethereum txHash rows before enforcing lowercase CHECK constraint
UPDATE "PrizePoolDonation" AS d
SET "txHash" = lower(d."txHash")
WHERE d."chain" = 'ethereum'
  AND d."txHash" <> lower(d."txHash")
  AND NOT EXISTS (
    SELECT 1
    FROM "PrizePoolDonation" AS d2
    WHERE d2."txHash" = lower(d."txHash")
      AND d2."id" <> d."id"
  );

-- 2. Non-negative balance & parameter CHECK constraints on PrizePool
DO $$ BEGIN
  ALTER TABLE "PrizePool"
    ADD CONSTRAINT "PrizePool_solanaBalanceMicroUsdc_nonneg"
    CHECK ("solanaBalanceMicroUsdc" >= 0);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "PrizePool"
    ADD CONSTRAINT "PrizePool_ethBalanceMicroUsdc_nonneg"
    CHECK ("ethBalanceMicroUsdc" >= 0);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "PrizePool"
    ADD CONSTRAINT "PrizePool_totalDonatedMicroUsdc_nonneg"
    CHECK ("totalDonatedMicroUsdc" >= 0);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "PrizePool"
    ADD CONSTRAINT "PrizePool_totalDistributedMicroUsdc_nonneg"
    CHECK ("totalDistributedMicroUsdc" >= 0);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "PrizePool"
    ADD CONSTRAINT "PrizePool_dailyDistributionBps_range"
    CHECK ("dailyDistributionBps" >= 0 AND "dailyDistributionBps" <= 10000);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "PrizePool"
    ADD CONSTRAINT "PrizePool_topN_range"
    CHECK ("topN" >= 1 AND "topN" <= 100);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- 3. Positive donation amount & lowercase Ethereum txHash CHECK constraints on PrizePoolDonation
DO $$ BEGIN
  ALTER TABLE "PrizePoolDonation"
    ADD CONSTRAINT "PrizePoolDonation_amountMicroUsdc_pos"
    CHECK ("amountMicroUsdc" > 0);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "PrizePoolDonation"
    ADD CONSTRAINT "PrizePoolDonation_eth_txHash_lower"
    CHECK ("chain" <> 'ethereum' OR ("txHash" = lower("txHash") AND "txHash" ~ '^0x[0-9a-f]{64}$'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- 4. Non-negative CHECK constraints on PrizePoolDistribution & PrizePoolEarning
DO $$ BEGIN
  ALTER TABLE "PrizePoolDistribution"
    ADD CONSTRAINT "PrizePoolDistribution_amounts_nonneg"
    CHECK (
      "poolBalanceMicroUsdc" >= 0
      AND "distributedMicroUsdc" >= 0
      AND "solanaDripMicroUsdc" >= 0
      AND "ethDripMicroUsdc" >= 0
      AND "recipientCount" >= 0
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "PrizePoolEarning"
    ADD CONSTRAINT "PrizePoolEarning_amountMicroUsdc_nonneg"
    CHECK ("amountMicroUsdc" >= 0);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- 5. Replace destructive ON DELETE CASCADE with ON DELETE RESTRICT on financial ledger FKs
ALTER TABLE "PrizePoolDonation" DROP CONSTRAINT IF EXISTS "PrizePoolDonation_poolId_fkey";
DO $$ BEGIN
  ALTER TABLE "PrizePoolDonation"
    ADD CONSTRAINT "PrizePoolDonation_poolId_fkey"
    FOREIGN KEY ("poolId") REFERENCES "PrizePool"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

ALTER TABLE "PrizePoolDistribution" DROP CONSTRAINT IF EXISTS "PrizePoolDistribution_poolId_fkey";
DO $$ BEGIN
  ALTER TABLE "PrizePoolDistribution"
    ADD CONSTRAINT "PrizePoolDistribution_poolId_fkey"
    FOREIGN KEY ("poolId") REFERENCES "PrizePool"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

ALTER TABLE "PrizePoolEarning" DROP CONSTRAINT IF EXISTS "PrizePoolEarning_distributionId_fkey";
DO $$ BEGIN
  ALTER TABLE "PrizePoolEarning"
    ADD CONSTRAINT "PrizePoolEarning_distributionId_fkey"
    FOREIGN KEY ("distributionId") REFERENCES "PrizePoolDistribution"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

ALTER TABLE "PrizePoolEarning" DROP CONSTRAINT IF EXISTS "PrizePoolEarning_poolId_fkey";
DO $$ BEGIN
  ALTER TABLE "PrizePoolEarning"
    ADD CONSTRAINT "PrizePoolEarning_poolId_fkey"
    FOREIGN KEY ("poolId") REFERENCES "PrizePool"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

ALTER TABLE "PrizePoolEarning" DROP CONSTRAINT IF EXISTS "PrizePoolEarning_userId_fkey";
DO $$ BEGIN
  ALTER TABLE "PrizePoolEarning"
    ADD CONSTRAINT "PrizePoolEarning_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- 6. Supporting index for SQL-ordered funded pool explorer queries
CREATE INDEX IF NOT EXISTS "PrizePool_solanaBalanceMicroUsdc_ethBalanceMicroUsdc_idx"
  ON "PrizePool"("solanaBalanceMicroUsdc", "ethBalanceMicroUsdc");
