-- Comment Protocol MVP tables (run after deploy)
CREATE TABLE IF NOT EXISTS "ProtocolApp" (
  "id" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "policyCid" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ProtocolApp_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "ProtocolComment" (
  "id" TEXT NOT NULL,
  "appId" TEXT NOT NULL,
  "targetHash" TEXT NOT NULL,
  "targetType" TEXT NOT NULL,
  "targetId" TEXT NOT NULL,
  "authorWallet" TEXT NOT NULL,
  "userId" TEXT,
  "parentId" TEXT,
  "cid" TEXT NOT NULL,
  "cidHash" TEXT NOT NULL,
  "signature" TEXT NOT NULL,
  "nonce" TEXT NOT NULL,
  "body" TEXT NOT NULL,
  "bodyFormat" TEXT NOT NULL DEFAULT 'plain_text',
  "client" TEXT NOT NULL,
  "score" INTEGER NOT NULL DEFAULT 1,
  "upvotes" INTEGER NOT NULL DEFAULT 0,
  "downvotes" INTEGER NOT NULL DEFAULT 0,
  "commitmentStatus" TEXT NOT NULL DEFAULT 'indexed',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ProtocolComment_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "ProtocolCommentVote" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "commentId" TEXT NOT NULL,
  "voteType" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ProtocolCommentVote_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "ProtocolIpfsBlob" (
  "cid" TEXT NOT NULL,
  "cidHash" TEXT NOT NULL,
  "json" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ProtocolIpfsBlob_pkey" PRIMARY KEY ("cid")
);

CREATE UNIQUE INDEX IF NOT EXISTS "ProtocolCommentVote_userId_commentId_key"
  ON "ProtocolCommentVote"("userId", "commentId");
CREATE INDEX IF NOT EXISTS "ProtocolComment_appId_targetHash_idx"
  ON "ProtocolComment"("appId", "targetHash");
CREATE INDEX IF NOT EXISTS "ProtocolComment_targetHash_idx"
  ON "ProtocolComment"("targetHash");

INSERT INTO "ProtocolApp" ("id", "name") VALUES ('topnews', 'TopNews')
  ON CONFLICT ("id") DO NOTHING;
INSERT INTO "ProtocolApp" ("id", "name") VALUES ('commentprotocol', 'Comment Protocol')
  ON CONFLICT ("id") DO NOTHING;
