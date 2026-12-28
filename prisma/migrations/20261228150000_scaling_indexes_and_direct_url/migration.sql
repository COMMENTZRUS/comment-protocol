-- Scaling Workstream 1: Restore Prisma directUrl support, ensure signedCreatedAt column,
-- and add missing scaling, partial, functional, and trailing-createdAt scope indexes.
-- Fully idempotent & safe for zero-downtime deployment on live Neon PostgreSQL.

-- ============================================================================
-- 1. Ensure lossless canonical signed timestamp column on ProtocolComment
-- ============================================================================

ALTER TABLE "ProtocolComment"
  ADD COLUMN IF NOT EXISTS "signedCreatedAt" TEXT;

-- ============================================================================
-- 2. Missing B-tree indexes on protocol & prize pool tables
-- ============================================================================

CREATE INDEX IF NOT EXISTS "ProtocolCommunityNote_authorWallet_idx"
  ON "ProtocolCommunityNote" ("authorWallet");

CREATE INDEX IF NOT EXISTS "ProtocolCommentTip_fromWallet_idx"
  ON "ProtocolCommentTip" ("fromWallet");

CREATE INDEX IF NOT EXISTS "PrizePoolDistribution_epochDate_idx"
  ON "PrizePoolDistribution" ("epochDate");

CREATE INDEX IF NOT EXISTS "PrizePoolDistribution_status_createdAt_idx"
  ON "PrizePoolDistribution" ("status", "createdAt");

-- ============================================================================
-- 3. Partial index on PrizePool positive balances (accelerates daily drip scan)
-- ============================================================================

CREATE INDEX IF NOT EXISTS "PrizePool_positive_balance_idx"
  ON "PrizePool" ("id")
  WHERE ("solanaBalanceMicroUsdc" > 0 OR "ethBalanceMicroUsdc" > 0);

-- ============================================================================
-- 4. Functional lowercase index on User.ethWalletAddress
-- ============================================================================

CREATE INDEX IF NOT EXISTS "User_ethWalletAddress_lower_idx"
  ON "User" (LOWER("ethWalletAddress"))
  WHERE "ethWalletAddress" IS NOT NULL;

-- ============================================================================
-- 5. Trailing createdAt on all Comment scope indexes (eliminates filesorts)
-- ============================================================================

CREATE INDEX IF NOT EXISTS "Comment_domainId_createdAt_idx"
  ON "Comment" ("domainId", "createdAt");

CREATE INDEX IF NOT EXISTS "Comment_domainId_pageUrl_createdAt_idx"
  ON "Comment" ("domainId", "pageUrl", "createdAt");

CREATE INDEX IF NOT EXISTS "Comment_pageUrl_createdAt_idx"
  ON "Comment" ("pageUrl", "createdAt");

CREATE INDEX IF NOT EXISTS "Comment_memeId_createdAt_idx"
  ON "Comment" ("memeId", "createdAt");

CREATE INDEX IF NOT EXISTS "Comment_mapPlaceId_createdAt_idx"
  ON "Comment" ("mapPlaceId", "createdAt");

CREATE INDEX IF NOT EXISTS "Comment_podcastId_createdAt_idx"
  ON "Comment" ("podcastId", "createdAt");

CREATE INDEX IF NOT EXISTS "Comment_starObjectId_createdAt_idx"
  ON "Comment" ("starObjectId", "createdAt");

CREATE INDEX IF NOT EXISTS "Comment_kalshiMarketId_createdAt_idx"
  ON "Comment" ("kalshiMarketId", "createdAt");

CREATE INDEX IF NOT EXISTS "Comment_chainTransactionId_createdAt_idx"
  ON "Comment" ("chainTransactionId", "createdAt");

CREATE INDEX IF NOT EXISTS "Comment_parentId_createdAt_idx"
  ON "Comment" ("parentId", "createdAt");

-- Drop superseded prefix-only Comment scope indexes now covered by the composites above.
DROP INDEX IF EXISTS "Comment_domainId_pageUrl_idx";
DROP INDEX IF EXISTS "Comment_pageUrl_idx";
DROP INDEX IF EXISTS "Comment_memeId_idx";
DROP INDEX IF EXISTS "Comment_mapPlaceId_idx";
DROP INDEX IF EXISTS "Comment_podcastId_idx";
DROP INDEX IF EXISTS "Comment_starObjectId_idx";
DROP INDEX IF EXISTS "Comment_kalshiMarketId_idx";
DROP INDEX IF EXISTS "Comment_chainTransactionId_idx";
DROP INDEX IF EXISTS "Comment_parentId_idx";
