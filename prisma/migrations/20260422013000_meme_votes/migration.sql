-- Add meme score + per-user meme votes.
ALTER TABLE "Meme"
ADD COLUMN "score" INTEGER NOT NULL DEFAULT 1;

CREATE TABLE "MemeVote" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "memeId" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "MemeVote_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "MemeVote_userId_memeId_key" ON "MemeVote"("userId", "memeId");
CREATE INDEX "MemeVote_memeId_idx" ON "MemeVote"("memeId");

ALTER TABLE "MemeVote"
ADD CONSTRAINT "MemeVote_userId_fkey"
FOREIGN KEY ("userId") REFERENCES "User"("id")
ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "MemeVote"
ADD CONSTRAINT "MemeVote_memeId_fkey"
FOREIGN KEY ("memeId") REFERENCES "Meme"("id")
ON DELETE CASCADE ON UPDATE CASCADE;
