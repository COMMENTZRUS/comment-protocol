import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getAuthedDbUser } from "@/lib/auth-user";
import { withV1Cors, v1CorsHeaders } from "@/lib/protocol/cors";
import { getThreadByTargetHash, type ProtocolCommentTreeNode } from "@/lib/protocol/service";

function collectCommentIds(nodes: ProtocolCommentTreeNode[], out: string[] = []): string[] {
  for (const n of nodes) {
    out.push(n.id);
    if (Array.isArray(n.replies) && n.replies.length > 0) {
      collectCommentIds(n.replies, out);
    }
  }
  return out;
}

const VALID_SORT = new Set(["newest", "reputation", "verified_human_first", "controversial"]);
const VALID_FILTER = new Set(["all", "verified_human", "high_reputation", "staked_claims"]);

export async function OPTIONS(req: NextRequest) {
  return new NextResponse(null, {
    status: 204,
    headers: v1CorsHeaders(req.headers.get("origin")),
  });
}

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ targetHash: string }> },
) {
  const origin = req.headers.get("origin");
  const { targetHash } = await context.params;
  const appId = req.nextUrl.searchParams.get("appId")?.trim() ?? "topnews";
  const sort = req.nextUrl.searchParams.get("sort")?.trim() ?? "reputation";
  const filter = req.nextUrl.searchParams.get("filter")?.trim() ?? "all";
  const lens = req.nextUrl.searchParams.get("lens")?.trim() || undefined;

  if (!/^[a-f0-9]{64}$/.test(targetHash)) {
    return withV1Cors(
      NextResponse.json({ error: "Invalid targetHash" }, { status: 400 }),
      origin,
    );
  }

  if (!VALID_SORT.has(sort)) {
    return withV1Cors(
      NextResponse.json({ error: "Invalid sort parameter" }, { status: 400 }),
      origin,
    );
  }

  if (!VALID_FILTER.has(filter)) {
    return withV1Cors(
      NextResponse.json({ error: "Invalid filter parameter" }, { status: 400 }),
      origin,
    );
  }

  const comments = await getThreadByTargetHash(appId, targetHash, { sort, filter, lens });

  let viewerVotedIds: string[] = [];
  const authHeader = req.headers.get("authorization");
  if (authHeader && comments.length > 0) {
    const viewer = await getAuthedDbUser(authHeader).catch(() => null);
    if (viewer) {
      const ids = collectCommentIds(comments);
      if (ids.length > 0) {
        const votes = await prisma.protocolCommentVote.findMany({
          where: { userId: viewer.id, commentId: { in: ids } },
          select: { commentId: true },
        });
        viewerVotedIds = votes.map((v) => v.commentId);
      }
    }
  }

  return withV1Cors(
    NextResponse.json({
      appId,
      targetHash,
      sort,
      filter,
      lens: lens ?? null,
      comments,
      viewerVotedIds,
    }),
    origin,
  );
}
