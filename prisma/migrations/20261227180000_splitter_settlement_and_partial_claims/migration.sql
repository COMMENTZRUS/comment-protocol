-- M-11 & M-15: Persist immutable per-earning on-chain Solana splitter settlement flag
-- and partial on-chain claim reconciliation counter on PrizePoolEarning.
-- Fully idempotent & safe for live Neon PostgreSQL deployments.

ALTER TABLE "PrizePoolEarning"
  ADD COLUMN IF NOT EXISTS "settledOnSolanaSplitter" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "collectedMicroUsdc" BIGINT NOT NULL DEFAULT 0;
