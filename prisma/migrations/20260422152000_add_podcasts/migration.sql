CREATE TABLE "Podcast" (
  "id" TEXT NOT NULL,
  "sourceUrl" TEXT NOT NULL,
  "embedUrl" TEXT NOT NULL,
  "title" TEXT NOT NULL DEFAULT '',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "Podcast_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "Podcast_sourceUrl_key" ON "Podcast"("sourceUrl");

ALTER TABLE "Comment"
ADD COLUMN "podcastId" TEXT;

CREATE INDEX "Comment_podcastId_idx" ON "Comment"("podcastId");

ALTER TABLE "Comment"
ADD CONSTRAINT "Comment_podcastId_fkey"
FOREIGN KEY ("podcastId") REFERENCES "Podcast"("id")
ON DELETE CASCADE ON UPDATE CASCADE;
