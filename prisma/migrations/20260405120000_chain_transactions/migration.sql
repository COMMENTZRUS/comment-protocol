-- CreateTable
CREATE TABLE "ChainTransaction" (
    "id" TEXT NOT NULL,
    "chainId" INTEGER NOT NULL,
    "txHash" TEXT NOT NULL,
    "label" TEXT NOT NULL DEFAULT '',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ChainTransaction_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ChainTransaction_chainId_txHash_key" ON "ChainTransaction"("chainId", "txHash");

-- CreateIndex
CREATE INDEX "ChainTransaction_chainId_txHash_idx" ON "ChainTransaction"("chainId", "txHash");

-- AlterTable
ALTER TABLE "Comment" ADD COLUMN "chainTransactionId" TEXT;

-- CreateIndex
CREATE INDEX "Comment_chainTransactionId_idx" ON "Comment"("chainTransactionId");

-- AddForeignKey
ALTER TABLE "Comment" ADD CONSTRAINT "Comment_chainTransactionId_fkey" FOREIGN KEY ("chainTransactionId") REFERENCES "ChainTransaction"("id") ON DELETE CASCADE ON UPDATE CASCADE;
