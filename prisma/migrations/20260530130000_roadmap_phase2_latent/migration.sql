-- Phase 2 latent: on-chain profile tracking + Community Notes (no UI)

ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "onChainProfilePda" TEXT;
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "profileCidHash" TEXT;

CREATE TABLE IF NOT EXISTS "ProtocolCommunityNote" (
    "id" TEXT NOT NULL,
    "appId" TEXT NOT NULL,
    "targetCommentId" TEXT NOT NULL,
    "claimHash" TEXT,
    "noteBody" TEXT NOT NULL,
    "sources" JSONB,
    "authorWallet" TEXT NOT NULL,
    "userId" TEXT,
    "reputationWeight" INTEGER NOT NULL DEFAULT 0,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ProtocolCommunityNote_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "ProtocolCommunityNote_targetCommentId_idx" ON "ProtocolCommunityNote"("targetCommentId");
CREATE INDEX IF NOT EXISTS "ProtocolCommunityNote_appId_status_idx" ON "ProtocolCommunityNote"("appId", "status");

DO $$ BEGIN
  ALTER TABLE "ProtocolCommunityNote" ADD CONSTRAINT "ProtocolCommunityNote_targetCommentId_fkey"
    FOREIGN KEY ("targetCommentId") REFERENCES "ProtocolComment"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE "ProtocolCommunityNote" ADD CONSTRAINT "ProtocolCommunityNote_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
