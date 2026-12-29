import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getAuthedDbUser } from "@/lib/auth-user";
import { v1CorsHeaders, v1CorsPreflight, withV1Cors } from "@/lib/protocol/cors";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";

function withPrivateNoStore(res: NextResponse, origin: string | null): NextResponse {
  withV1Cors(res, origin);
  res.headers.set("Cache-Control", "private, no-store");
  const existingVary = res.headers.get("vary") ?? "";
  const varyParts = new Set(
    existingVary
      .split(",")
      .map((v) => v.trim())
      .filter(Boolean),
  );
  const lower = new Set(Array.from(varyParts, (v) => v.toLowerCase()));
  if (!lower.has("origin")) varyParts.add("Origin");
  if (!lower.has("authorization")) varyParts.add("Authorization");
  res.headers.set("Vary", Array.from(varyParts).join(", "));
  return res;
}

export async function OPTIONS(req: NextRequest) {
  return v1CorsPreflight(req);
}

/**
 * Lightweight authenticated viewer-votes overlay for a thread (`targetHash`).
 * Allows clients (such as the browser extension) to fetch the public thread
 * from the edge CDN without an `Authorization` header while fetching only the
 * signed-in viewer's voted comment IDs from this tiny private endpoint.
 */
export async function GET(
  req: NextRequest,
  context: { params: Promise<{ targetHash: string }> },
) {
  const origin = req.headers.get("origin");
  const rl = await checkRateLimit(`protocol-thread-viewer-votes:${getClientIp(req)}`, 120, 60);
  if (!rl.allowed) {
    const limited = rateLimitResponse(rl.retryAfterSeconds, v1CorsHeaders(origin));
    limited.headers.set("Cache-Control", "private, no-store");
    return limited;
  }

  const { targetHash } = await context.params;
  if (!/^[a-f0-9]{64}$/.test(targetHash)) {
    return withPrivateNoStore(
      NextResponse.json({ error: "Invalid targetHash" }, { status: 400 }),
      origin,
    );
  }

  const appId = req.nextUrl.searchParams.get("appId")?.trim() || undefined;
  if (appId && appId.length > 64) {
    return withPrivateNoStore(
      NextResponse.json({ error: "Invalid appId" }, { status: 400 }),
      origin,
    );
  }
  const authHeader = req.headers.get("authorization")?.trim() || null;

  if (!authHeader) {
    return withPrivateNoStore(
      NextResponse.json({
        targetHash,
        viewerVotedIds: [] as string[],
        viewerVotes: {} as Record<string, number>,
      }),
      origin,
    );
  }

  const viewer = await getAuthedDbUser(authHeader).catch(() => null);
  if (!viewer) {
    return withPrivateNoStore(
      NextResponse.json({
        targetHash,
        viewerVotedIds: [] as string[],
        viewerVotes: {} as Record<string, number>,
      }),
      origin,
    );
  }

  const votes = await prisma.protocolCommentVote.findMany({
    where: {
      userId: viewer.id,
      comment: {
        targetHash,
        hidden: false,
        ...(appId ? { appId } : {}),
      },
    },
    orderBy: { createdAt: "desc" },
    select: {
      commentId: true,
      value: true,
    },
    take: 1000,
  });

  const viewerVotedIds: string[] = [];
  const viewerVotes: Record<string, number> = {};
  for (const v of votes) {
    viewerVotes[v.commentId] = v.value;
    if (v.value > 0) {
      viewerVotedIds.push(v.commentId);
    }
  }

  return withPrivateNoStore(
    NextResponse.json({
      targetHash,
      viewerVotedIds,
      viewerVotes,
    }),
    origin,
  );
}
