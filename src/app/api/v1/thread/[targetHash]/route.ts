import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { applyEdgeCacheHeaders } from "@/lib/api-helpers";
import { getAuthedDbUser } from "@/lib/auth-user";
import { v1CorsHeaders, v1CorsPreflight, withV1Cors } from "@/lib/protocol/cors";
import { getThreadByTargetHash, type ProtocolCommentTreeNode } from "@/lib/protocol/service";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";

function collectCommentIds(nodes: ProtocolCommentTreeNode[], out: string[] = []): string[] {
  for (const n of nodes) {
    out.push(n.id);
    if (Array.isArray(n.replies) && n.replies.length > 0) {
      collectCommentIds(n.replies, out);
    }
  }
  return out;
}

const VALID_SORT = new Set(["newest", "oldest", "reputation", "verified_human_first", "controversial"]);
const VALID_FILTER = new Set(["all", "verified_human", "high_reputation", "staked_claims"]);

export async function OPTIONS(req: NextRequest) {
  return v1CorsPreflight(req);
}

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ targetHash: string }> },
) {
  const origin = req.headers.get("origin");
  // H-11: Rate-limit public thread reads so unauthenticated traffic cannot amplify DB/Privy load.
  const rl = await checkRateLimit(`protocol-thread:${getClientIp(req)}`, 120, 60);
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds, v1CorsHeaders(origin));
  }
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
  const authHeader = req.headers.get("authorization")?.trim() || null;
  if (authHeader && comments.length > 0) {
    const viewer = await getAuthedDbUser(authHeader).catch(() => null);
    if (viewer) {
      const ids = collectCommentIds(comments);
      if (ids.length > 0) {
        const votes = await prisma.protocolCommentVote.findMany({
          where: { userId: viewer.id, commentId: { in: ids }, value: { gt: 0 } },
          select: { commentId: true },
        });
        viewerVotedIds = votes.map((v) => v.commentId);
      }
    }
  }

  const freshBypass =
    req.nextUrl.searchParams.get("fresh") === "1" ||
    req.nextUrl.searchParams.has("_t");

  const res = NextResponse.json({
    appId,
    targetHash,
    sort,
    filter,
    lens: lens ?? null,
    comments,
    viewerVotedIds,
  });
  if (freshBypass) {
    res.headers.set("Cache-Control", "private, no-store");
    return withV1Cors(res, origin);
  }
  return applyEdgeCacheHeaders(
    res,
    req,
    "public, s-maxage=10, stale-while-revalidate=15",
    { branchesOnAuth: true },
  );
}
