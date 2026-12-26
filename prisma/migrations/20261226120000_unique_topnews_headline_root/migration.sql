-- Prevent concurrent TOCTOU races from creating multiple active TopNews headline root comments
-- for the same (appId, targetHash) thread.
CREATE UNIQUE INDEX IF NOT EXISTS "ProtocolComment_topnews_headline_root_uq"
ON "ProtocolComment" ("appId", "targetHash")
WHERE "appId" = 'topnews'
  AND "hidden" = false
  AND "authorDeletedAt" IS NULL
  AND (LOWER("client") = 'topnews-headline' OR LOWER("targetId") LIKE '%/headline/%');
