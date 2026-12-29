-- M-12: Add `updatedAt` timestamp to `ReputationSnapshot` so active chunk persistence
-- and resume heartbeats refresh the 15-minute staleness guard accurately.
-- Fully idempotent for safe deployment on both fresh CI Postgres and live Neon PostgreSQL.

ALTER TABLE "ReputationSnapshot"
  ADD COLUMN IF NOT EXISTS "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

UPDATE "ReputationSnapshot"
SET "updatedAt" = "createdAt"
WHERE "updatedAt" IS NULL;
