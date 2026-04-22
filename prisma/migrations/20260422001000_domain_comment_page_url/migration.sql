-- Per-page (full URL) scoping for domain comments.
ALTER TABLE "Comment"
ADD COLUMN "pageUrl" TEXT;

CREATE INDEX "Comment_domainId_pageUrl_idx" ON "Comment"("domainId", "pageUrl");
