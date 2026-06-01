-- Community note votes, staked claims, bridge mappings

CREATE TABLE IF NOT EXISTS "ProtocolCommunityNoteVote" (
    "id" TEXT NOT NULL,
    "noteId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "vote" TEXT NOT NULL,
    "weight" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ProtocolCommunityNoteVote_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "ProtocolCommunityNoteVote_userId_noteId_key"
  ON "ProtocolCommunityNoteVote"("userId", "noteId");
CREATE INDEX IF NOT EXISTS "ProtocolCommunityNoteVote_noteId_idx"
  ON "ProtocolCommunityNoteVote"("noteId");

DO $$ BEGIN
  ALTER TABLE "ProtocolCommunityNoteVote" ADD CONSTRAINT "ProtocolCommunityNoteVote_noteId_fkey"
    FOREIGN KEY ("noteId") REFERENCES "ProtocolCommunityNote"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "ProtocolCommunityNoteVote" ADD CONSTRAINT "ProtocolCommunityNoteVote_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS "ProtocolStakedClaim" (
    "id" TEXT NOT NULL,
    "commentId" TEXT NOT NULL,
    "stakerWallet" TEXT NOT NULL,
    "userId" TEXT,
    "stakeReputation" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'active',
    "slashedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ProtocolStakedClaim_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "ProtocolStakedClaim_commentId_idx" ON "ProtocolStakedClaim"("commentId");
CREATE INDEX IF NOT EXISTS "ProtocolStakedClaim_stakerWallet_idx" ON "ProtocolStakedClaim"("stakerWallet");
CREATE INDEX IF NOT EXISTS "ProtocolStakedClaim_status_idx" ON "ProtocolStakedClaim"("status");

DO $$ BEGIN
  ALTER TABLE "ProtocolStakedClaim" ADD CONSTRAINT "ProtocolStakedClaim_commentId_fkey"
    FOREIGN KEY ("commentId") REFERENCES "ProtocolComment"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "ProtocolStakedClaim" ADD CONSTRAINT "ProtocolStakedClaim_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS "ProtocolBridgeMapping" (
    "id" TEXT NOT NULL,
    "bridge" TEXT NOT NULL,
    "externalId" TEXT NOT NULL,
    "appId" TEXT NOT NULL,
    "targetType" TEXT NOT NULL,
    "targetId" TEXT NOT NULL,
    "targetHash" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ProtocolBridgeMapping_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "ProtocolBridgeMapping_bridge_externalId_key"
  ON "ProtocolBridgeMapping"("bridge", "externalId");
CREATE INDEX IF NOT EXISTS "ProtocolBridgeMapping_targetHash_idx" ON "ProtocolBridgeMapping"("targetHash");
CREATE INDEX IF NOT EXISTS "ProtocolBridgeMapping_appId_idx" ON "ProtocolBridgeMapping"("appId");
