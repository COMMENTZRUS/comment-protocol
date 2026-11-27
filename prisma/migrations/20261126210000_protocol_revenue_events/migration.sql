-- CreateTable
CREATE TABLE "ProtocolRevenueEvent" (
    "id" TEXT NOT NULL,
    "source" TEXT NOT NULL DEFAULT 'domain_mint',
    "chain" TEXT NOT NULL,
    "topicType" TEXT NOT NULL DEFAULT 'domain',
    "topicKey" TEXT NOT NULL,
    "txHash" TEXT NOT NULL,
    "payerAddress" TEXT NOT NULL,
    "userId" TEXT,
    "revenueWalletAddress" TEXT NOT NULL,
    "grossAmountMicroUsdc" BIGINT NOT NULL,
    "feeBps" INTEGER NOT NULL DEFAULT 350,
    "feeAmountMicroUsdc" BIGINT NOT NULL,
    "poolSeedMicroUsdc" BIGINT NOT NULL,
    "settledOnChain" BOOLEAN NOT NULL DEFAULT false,
    "settlementTxHash" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ProtocolRevenueEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ProtocolRevenueEvent_txHash_key" ON "ProtocolRevenueEvent"("txHash");

-- CreateIndex
CREATE INDEX "ProtocolRevenueEvent_chain_createdAt_idx" ON "ProtocolRevenueEvent"("chain", "createdAt");

-- CreateIndex
CREATE INDEX "ProtocolRevenueEvent_topicType_topicKey_idx" ON "ProtocolRevenueEvent"("topicType", "topicKey");

-- CreateIndex
CREATE INDEX "ProtocolRevenueEvent_userId_idx" ON "ProtocolRevenueEvent"("userId");

-- AddForeignKey
ALTER TABLE "ProtocolRevenueEvent" ADD CONSTRAINT "ProtocolRevenueEvent_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
