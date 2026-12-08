-- CreateTable
CREATE TABLE IF NOT EXISTS "DomainSponsor" (
    "id" TEXT NOT NULL,
    "domainId" TEXT NOT NULL,
    "hostname" TEXT NOT NULL,
    "ownerUserId" TEXT NOT NULL,
    "verificationToken" TEXT NOT NULL,
    "verified" BOOLEAN NOT NULL DEFAULT false,
    "verifiedAt" TIMESTAMP(3),
    "brandName" TEXT NOT NULL DEFAULT '',
    "description" TEXT NOT NULL DEFAULT '',
    "ctaLabel" TEXT NOT NULL DEFAULT '',
    "ctaUrl" TEXT NOT NULL DEFAULT '',
    "pinnedNote" TEXT NOT NULL DEFAULT '',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DomainSponsor_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "DomainSponsor_domainId_key" ON "DomainSponsor"("domainId");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "DomainSponsor_hostname_key" ON "DomainSponsor"("hostname");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "DomainSponsor_ownerUserId_idx" ON "DomainSponsor"("ownerUserId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "DomainSponsor_verified_verifiedAt_idx" ON "DomainSponsor"("verified", "verifiedAt");

-- AddForeignKey
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'DomainSponsor_domainId_fkey'
  ) THEN
    ALTER TABLE "DomainSponsor"
      ADD CONSTRAINT "DomainSponsor_domainId_fkey"
      FOREIGN KEY ("domainId") REFERENCES "Domain"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

-- AddForeignKey
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'DomainSponsor_ownerUserId_fkey'
  ) THEN
    ALTER TABLE "DomainSponsor"
      ADD CONSTRAINT "DomainSponsor_ownerUserId_fkey"
      FOREIGN KEY ("ownerUserId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
