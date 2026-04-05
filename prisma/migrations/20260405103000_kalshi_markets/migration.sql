-- CreateTable
CREATE TABLE "KalshiMarket" (
    "id" TEXT NOT NULL,
    "ticker" TEXT NOT NULL,
    "title" TEXT NOT NULL DEFAULT '',
    "eventTicker" TEXT NOT NULL DEFAULT '',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "KalshiMarket_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "KalshiMarket_ticker_key" ON "KalshiMarket"("ticker");

-- CreateIndex
CREATE INDEX "KalshiMarket_ticker_idx" ON "KalshiMarket"("ticker");

-- AlterTable
ALTER TABLE "Comment" ADD COLUMN "kalshiMarketId" TEXT;

-- CreateIndex
CREATE INDEX "Comment_kalshiMarketId_idx" ON "Comment"("kalshiMarketId");

-- AddForeignKey
ALTER TABLE "Comment" ADD CONSTRAINT "Comment_kalshiMarketId_fkey" FOREIGN KEY ("kalshiMarketId") REFERENCES "KalshiMarket"("id") ON DELETE CASCADE ON UPDATE CASCADE;
