-- Backfill ProtocolComment.targetDomain for pre-Dec-28 rows and reconcile DomainPool.commentCount.
-- Fully idempotent for live Neon PostgreSQL and fresh CI databases.

-- 1. Backfill targetDomain for legacy `targetType = 'domain'` rows
UPDATE "ProtocolComment"
SET "targetDomain" = REGEXP_REPLACE(
  LOWER(SPLIT_PART(SPLIT_PART(TRIM("targetId"), '/', 1), ':', 1)),
  '^www\.',
  ''
)
WHERE "targetDomain" IS NULL
  AND "targetType" = 'domain'
  AND REGEXP_REPLACE(
    LOWER(SPLIT_PART(SPLIT_PART(TRIM("targetId"), '/', 1), ':', 1)),
    '^www\.',
    ''
  ) ~ '^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}$';

-- 2. Backfill targetDomain for legacy `targetType = 'url'` rows
UPDATE "ProtocolComment"
SET "targetDomain" = REGEXP_REPLACE(
  LOWER(
    SPLIT_PART(
      SPLIT_PART(
        SPLIT_PART(
          REGEXP_REPLACE(TRIM("targetId"), '^https?://([^/@?#]*@)?', '', 'i'),
          '/',
          1
        ),
        '?',
        1
      ),
      ':',
      1
    )
  ),
  '^www\.',
  ''
)
WHERE "targetDomain" IS NULL
  AND "targetType" = 'url'
  AND TRIM("targetId") ~* '^https?://'
  AND REGEXP_REPLACE(
    LOWER(
      SPLIT_PART(
        SPLIT_PART(
          SPLIT_PART(
            REGEXP_REPLACE(TRIM("targetId"), '^https?://([^/@?#]*@)?', '', 'i'),
            '/',
            1
          ),
          '?',
          1
        ),
        ':',
        1
      )
    ),
    '^www\.',
    ''
  ) ~ '^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}$';

-- 3. Reconcile RewardPool.commentCount upward to include all visible web + protocol comments
WITH web_counts AS (
  SELECT "domainId", COUNT(*)::int AS cnt
  FROM "Comment"
  WHERE "domainId" IS NOT NULL
  GROUP BY "domainId"
),
proto_counts AS (
  SELECT
    CASE
      WHEN LOWER("targetDomain") = 'toptop.network' THEN 'topnews.network'
      ELSE LOWER("targetDomain")
    END AS apex,
    COUNT(*)::int AS cnt
  FROM "ProtocolComment"
  WHERE "hidden" = false
    AND "targetDomain" IS NOT NULL
  GROUP BY 1
)
UPDATE "RewardPool" rp
SET "commentCount" = GREATEST(
  rp."commentCount",
  COALESCE(wc.cnt, 0) + COALESCE(pc.cnt, 0)
)
FROM "Domain" d
LEFT JOIN web_counts wc ON wc."domainId" = d."id"
LEFT JOIN proto_counts pc ON pc.apex = REGEXP_REPLACE(LOWER(d."hostname"), '^www\.', '')
WHERE rp."domainId" = d."id"
  AND rp."commentCount" < COALESCE(wc.cnt, 0) + COALESCE(pc.cnt, 0);
