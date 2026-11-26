-- TopNews-compatible User Profile & 3 USDC Wallets (Comment Earnings, Reputation Wallet, Tip Jar)
-- Idempotent PostgreSQL migration: safe to re-run.

ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "about" TEXT;
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "email" TEXT;
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "emailNotifications" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "commentEarningsMicroUsdc" BIGINT NOT NULL DEFAULT 0;
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "reputationMicroUsdc" BIGINT NOT NULL DEFAULT 0;
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "tipJarMicroUsdc" BIGINT NOT NULL DEFAULT 0;
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "tipDestination" TEXT NOT NULL DEFAULT 'comment_earnings';

DO $$ BEGIN
  ALTER TABLE "User"
    ADD CONSTRAINT "User_wallet_balances_nonneg"
    CHECK (
      "commentEarningsMicroUsdc" >= 0
      AND "reputationMicroUsdc" >= 0
      AND "tipJarMicroUsdc" >= 0
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "User"
    ADD CONSTRAINT "User_tipDestination_valid"
    CHECK ("tipDestination" IN ('comment_earnings', 'reputation', 'tip_jar'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS "UserWalletLedger" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "wallet" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "amountMicroUsdc" BIGINT NOT NULL,
    "chain" TEXT,
    "txHash" TEXT,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "UserWalletLedger_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "UserWalletLedger_txHash_key" ON "UserWalletLedger"("txHash");
CREATE INDEX IF NOT EXISTS "UserWalletLedger_userId_createdAt_idx" ON "UserWalletLedger"("userId", "createdAt");
CREATE INDEX IF NOT EXISTS "UserWalletLedger_kind_userId_idx" ON "UserWalletLedger"("kind", "userId");

DO $$ BEGIN
  ALTER TABLE "UserWalletLedger"
    ADD CONSTRAINT "UserWalletLedger_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS "UserWithdrawalRequest" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "amountMicroUsdc" BIGINT NOT NULL,
    "chain" TEXT NOT NULL,
    "destinationAddress" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "payoutTxHash" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "UserWithdrawalRequest_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "UserWithdrawalRequest_userId_createdAt_idx" ON "UserWithdrawalRequest"("userId", "createdAt");

DO $$ BEGIN
  ALTER TABLE "UserWithdrawalRequest"
    ADD CONSTRAINT "UserWithdrawalRequest_amount_pos"
    CHECK ("amountMicroUsdc" > 0);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "UserWithdrawalRequest"
    ADD CONSTRAINT "UserWithdrawalRequest_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
