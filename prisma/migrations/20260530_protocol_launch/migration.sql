-- Protocol v1 launch extensions: on-chain fields, reports, moderation, identity wallet

ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "walletAddress" TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS "User_walletAddress_key" ON "User"("walletAddress");
CREATE INDEX IF NOT EXISTS "User_walletAddress_idx" ON "User"("walletAddress");

ALTER TABLE "ProtocolComment" ADD COLUMN IF NOT EXISTS "categoryTag" TEXT;
ALTER TABLE "ProtocolComment" ADD COLUMN IF NOT EXISTS "solanaRecordPubkey" TEXT;
ALTER TABLE "ProtocolComment" ADD COLUMN IF NOT EXISTS "commitTxSignature" TEXT;
ALTER TABLE "ProtocolComment" ADD COLUMN IF NOT EXISTS "onChainSlot" BIGINT;
ALTER TABLE "ProtocolComment" ADD COLUMN IF NOT EXISTS "hidden" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "ProtocolComment" ALTER COLUMN "commitmentStatus" SET DEFAULT 'pending';

CREATE INDEX IF NOT EXISTS "ProtocolComment_appId_createdAt_idx" ON "ProtocolComment"("appId", "createdAt");
CREATE INDEX IF NOT EXISTS "ProtocolComment_appId_categoryTag_createdAt_idx" ON "ProtocolComment"("appId", "categoryTag", "createdAt");
CREATE INDEX IF NOT EXISTS "ProtocolComment_commitmentStatus_idx" ON "ProtocolComment"("commitmentStatus");

CREATE TABLE IF NOT EXISTS "ProtocolReport" (
    "id" TEXT NOT NULL,
    "commentId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "reasonCode" INTEGER NOT NULL DEFAULT 0,
    "status" TEXT NOT NULL DEFAULT 'open',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ProtocolReport_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "ProtocolReport_userId_commentId_key" ON "ProtocolReport"("userId", "commentId");
CREATE INDEX IF NOT EXISTS "ProtocolReport_commentId_idx" ON "ProtocolReport"("commentId");
CREATE INDEX IF NOT EXISTS "ProtocolReport_status_idx" ON "ProtocolReport"("status");

ALTER TABLE "ProtocolReport" DROP CONSTRAINT IF EXISTS "ProtocolReport_commentId_fkey";
ALTER TABLE "ProtocolReport" ADD CONSTRAINT "ProtocolReport_commentId_fkey" FOREIGN KEY ("commentId") REFERENCES "ProtocolComment"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ProtocolReport" DROP CONSTRAINT IF EXISTS "ProtocolReport_userId_fkey";
ALTER TABLE "ProtocolReport" ADD CONSTRAINT "ProtocolReport_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE IF NOT EXISTS "ProtocolModerationAction" (
    "id" TEXT NOT NULL,
    "commentId" TEXT NOT NULL,
    "adminDid" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ProtocolModerationAction_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "ProtocolModerationAction_commentId_idx" ON "ProtocolModerationAction"("commentId");

ALTER TABLE "ProtocolModerationAction" DROP CONSTRAINT IF EXISTS "ProtocolModerationAction_commentId_fkey";
ALTER TABLE "ProtocolModerationAction" ADD CONSTRAINT "ProtocolModerationAction_commentId_fkey" FOREIGN KEY ("commentId") REFERENCES "ProtocolComment"("id") ON DELETE CASCADE ON UPDATE CASCADE;
