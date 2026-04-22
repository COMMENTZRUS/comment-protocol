ALTER TABLE "Domain"
ADD COLUMN "creationTxSignature" TEXT;

CREATE UNIQUE INDEX "Domain_creationTxSignature_key"
ON "Domain"("creationTxSignature");
