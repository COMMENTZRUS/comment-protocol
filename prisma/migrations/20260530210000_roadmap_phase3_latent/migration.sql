-- Phase 3 latent: thread gates, moderation pools/lenses/appeals, agent comments

ALTER TABLE "ProtocolComment" ADD COLUMN IF NOT EXISTS "commentKind" TEXT NOT NULL DEFAULT 'human';
ALTER TABLE "ProtocolComment" ADD COLUMN IF NOT EXISTS "agentDid" TEXT;

CREATE TABLE IF NOT EXISTS "ProtocolThreadGate" (
    "id" TEXT NOT NULL,
    "appId" TEXT NOT NULL,
    "targetHash" TEXT NOT NULL,
    "minHumanityTier" INTEGER NOT NULL DEFAULT 0,
    "minReputation" INTEGER NOT NULL DEFAULT 0,
    "requiredTokenMint" TEXT,
    "minTokenBalance" BIGINT,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ProtocolThreadGate_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "ProtocolThreadGate_appId_targetHash_key" ON "ProtocolThreadGate"("appId", "targetHash");
CREATE INDEX IF NOT EXISTS "ProtocolThreadGate_appId_idx" ON "ProtocolThreadGate"("appId");

CREATE TABLE IF NOT EXISTS "ProtocolModeratorPool" (
    "id" TEXT NOT NULL,
    "appId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "memberWallets" JSONB NOT NULL DEFAULT '[]',
    "policyMode" TEXT NOT NULL DEFAULT 'community',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ProtocolModeratorPool_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "ProtocolModeratorPool_appId_idx" ON "ProtocolModeratorPool"("appId");

CREATE TABLE IF NOT EXISTS "ProtocolModerationLens" (
    "id" TEXT NOT NULL,
    "appId" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "rulesJson" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ProtocolModerationLens_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "ProtocolModerationLens_appId_slug_key" ON "ProtocolModerationLens"("appId", "slug");

CREATE TABLE IF NOT EXISTS "ProtocolAppeal" (
    "id" TEXT NOT NULL,
    "commentId" TEXT NOT NULL,
    "appellantWallet" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'open',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ProtocolAppeal_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "ProtocolAppeal_commentId_idx" ON "ProtocolAppeal"("commentId");
CREATE INDEX IF NOT EXISTS "ProtocolAppeal_status_idx" ON "ProtocolAppeal"("status");

-- Seed default moderation lenses (latent — API-only application)
INSERT INTO "ProtocolModerationLens" ("id", "appId", "slug", "label", "rulesJson")
VALUES
  ('lens-topnews-default', 'topnews', 'default', 'Default', '{"minHumanityTier":0,"hideReported":false}'),
  ('lens-topnews-verified', 'topnews', 'verified_human_only', 'Verified Humans Only', '{"minHumanityTier":1,"hideReported":false}'),
  ('lens-topnews-nospam', 'topnews', 'no_spam', 'No-Spam Lens', '{"minHumanityTier":1,"minReputation":3,"hideReported":true}')
ON CONFLICT ("appId", "slug") DO NOTHING;
