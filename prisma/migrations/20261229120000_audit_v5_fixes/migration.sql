-- Audit v5 Remediation (Track 1: Write Path, Redis & Database)
-- 1. C-1: Add lossless `canonicalExtrasJson` column on `ProtocolComment`
-- 2. M-1: Add dedicated `deleteCommittingAt` lock column on `ProtocolComment`
-- 3. M-3/M-4: Drop unused `User_ethWalletAddress_lower_idx` and enforce lowercase `User.ethWalletAddress`
-- Fully idempotent for safe deployment on both fresh CI Postgres and live Neon PostgreSQL.

-- ============================================================================
-- 1. ProtocolComment lossless canonical extras & dedicated delete lock column
-- ============================================================================

ALTER TABLE "ProtocolComment"
  ADD COLUMN IF NOT EXISTS "canonicalExtrasJson" TEXT;

ALTER TABLE "ProtocolComment"
  ADD COLUMN IF NOT EXISTS "deleteCommittingAt" TIMESTAMP(3);

-- ============================================================================
-- 2. Drop unused functional index on User.ethWalletAddress
-- ============================================================================

DROP INDEX IF EXISTS "User_ethWalletAddress_lower_idx";

-- ============================================================================
-- 3. Enforce canonical lowercase normalization on User.ethWalletAddress
-- ============================================================================

-- Safely lowercase any remaining mixed-case values that do not collide with an existing lowercase row.
UPDATE "User" u
SET "ethWalletAddress" = LOWER(u."ethWalletAddress")
WHERE u."ethWalletAddress" IS NOT NULL
  AND u."ethWalletAddress" <> LOWER(u."ethWalletAddress")
  AND NOT EXISTS (
    SELECT 1
    FROM "User" u2
    WHERE u2."id" <> u."id"
      AND u2."ethWalletAddress" = LOWER(u."ethWalletAddress")
  );

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'User_ethWalletAddress_lowercase_check'
  ) AND NOT EXISTS (
    SELECT 1
    FROM "User"
    WHERE "ethWalletAddress" IS NOT NULL
      AND "ethWalletAddress" <> LOWER("ethWalletAddress")
  ) THEN
    ALTER TABLE "User"
      ADD CONSTRAINT "User_ethWalletAddress_lowercase_check"
      CHECK ("ethWalletAddress" IS NULL OR "ethWalletAddress" = LOWER("ethWalletAddress"));
  END IF;
END $$;
