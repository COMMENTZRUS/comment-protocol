-- Unified Comment Protocol & TopNews Proof of Humanity (Humanity Protocol + Gitcoin Passport)
-- and OG 69 badge parity fields + HumanityOAuthState table.
-- Fully idempotent & safe for live Neon PostgreSQL deployments.

-- AlterTable: User
ALTER TABLE "User"
  ADD COLUMN IF NOT EXISTS "humanityVerified" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "humanityVerifiedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "humanityExpiresAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "humanityAppScopedUserId" TEXT,
  ADD COLUMN IF NOT EXISTS "humanityHumanId" TEXT,
  ADD COLUMN IF NOT EXISTS "gitcoinVerified" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "gitcoinScore" DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS "gitcoinVerifiedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "gitcoinExpiresAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "gitcoinPassportAddress" TEXT,
  ADD COLUMN IF NOT EXISTS "og69Verified" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "og69VerifiedAt" TIMESTAMP(3);

-- CreateIndex: User unique & badge indexes
CREATE UNIQUE INDEX IF NOT EXISTS "User_humanityAppScopedUserId_key"
  ON "User"("humanityAppScopedUserId");

CREATE UNIQUE INDEX IF NOT EXISTS "User_gitcoinPassportAddress_key"
  ON "User"("gitcoinPassportAddress");

CREATE INDEX IF NOT EXISTS "User_og69Verified_og69VerifiedAt_idx"
  ON "User"("og69Verified", "og69VerifiedAt");

-- CreateTable: HumanityOAuthState
CREATE TABLE IF NOT EXISTS "HumanityOAuthState" (
    "state" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "codeVerifier" TEXT NOT NULL,
    "nonce" TEXT NOT NULL,
    "returnTo" TEXT,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "HumanityOAuthState_pkey" PRIMARY KEY ("state")
);

-- CreateIndex: HumanityOAuthState
CREATE INDEX IF NOT EXISTS "HumanityOAuthState_userId_idx"
  ON "HumanityOAuthState"("userId");

CREATE INDEX IF NOT EXISTS "HumanityOAuthState_expiresAt_idx"
  ON "HumanityOAuthState"("expiresAt");

-- AddForeignKey: HumanityOAuthState -> User
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'HumanityOAuthState_userId_fkey'
  ) THEN
    ALTER TABLE "HumanityOAuthState"
      ADD CONSTRAINT "HumanityOAuthState_userId_fkey"
      FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
