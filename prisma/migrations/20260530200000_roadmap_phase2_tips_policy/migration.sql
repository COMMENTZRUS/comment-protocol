-- Phase 2: comment tips, app policy fields, World ID nullifier

ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "worldIdNullifier" TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS "User_worldIdNullifier_key" ON "User"("worldIdNullifier");

ALTER TABLE "ProtocolApp" ADD COLUMN IF NOT EXISTS "tippingEnabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "ProtocolApp" ADD COLUMN IF NOT EXISTS "tipFeeBps" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "ProtocolApp" ADD COLUMN IF NOT EXISTS "moderationPolicyJson" JSONB;

CREATE TABLE IF NOT EXISTS "ProtocolCommentTip" (
    "id" TEXT NOT NULL,
    "appId" TEXT NOT NULL,
    "commentId" TEXT NOT NULL,
    "fromWallet" TEXT NOT NULL,
    "toWallet" TEXT NOT NULL,
    "fromUserId" TEXT,
    "mint" TEXT NOT NULL DEFAULT 'SOL',
    "amountLamports" BIGINT,
    "amountMicroUsdc" BIGINT,
    "txSignature" TEXT NOT NULL,
    "appFeeBps" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ProtocolCommentTip_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "ProtocolCommentTip_txSignature_key" ON "ProtocolCommentTip"("txSignature");
CREATE INDEX IF NOT EXISTS "ProtocolCommentTip_commentId_idx" ON "ProtocolCommentTip"("commentId");
CREATE INDEX IF NOT EXISTS "ProtocolCommentTip_toWallet_idx" ON "ProtocolCommentTip"("toWallet");
CREATE INDEX IF NOT EXISTS "ProtocolCommentTip_appId_createdAt_idx" ON "ProtocolCommentTip"("appId", "createdAt");

DO $$ BEGIN
  ALTER TABLE "ProtocolCommentTip" ADD CONSTRAINT "ProtocolCommentTip_appId_fkey"
    FOREIGN KEY ("appId") REFERENCES "ProtocolApp"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE "ProtocolCommentTip" ADD CONSTRAINT "ProtocolCommentTip_commentId_fkey"
    FOREIGN KEY ("commentId") REFERENCES "ProtocolComment"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE "ProtocolCommentTip" ADD CONSTRAINT "ProtocolCommentTip_fromUserId_fkey"
    FOREIGN KEY ("fromUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
