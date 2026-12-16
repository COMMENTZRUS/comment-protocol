-- Unified L1 Prize Pools: external L2 board contributor ranking snapshots (e.g. TopNews)
CREATE TABLE IF NOT EXISTS "PoolExternalRanking" (
    "id" TEXT NOT NULL,
    "poolId" TEXT NOT NULL,
    "appId" TEXT NOT NULL,
    "epochDate" TEXT NOT NULL,
    "entries" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PoolExternalRanking_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "PoolExternalRanking_poolId_epochDate_key"
    ON "PoolExternalRanking"("poolId", "epochDate");

CREATE INDEX IF NOT EXISTS "PoolExternalRanking_appId_epochDate_idx"
    ON "PoolExternalRanking"("appId", "epochDate");

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'PoolExternalRanking_poolId_fkey'
    ) THEN
        ALTER TABLE "PoolExternalRanking"
            ADD CONSTRAINT "PoolExternalRanking_poolId_fkey"
            FOREIGN KEY ("poolId") REFERENCES "PrizePool"("id")
            ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
END $$;
