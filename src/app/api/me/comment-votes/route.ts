import { NextRequest, NextResponse } from "next/server";
import type { Prisma } from "@prisma/client";
import { getAuthedDbUser } from "@/lib/auth-user";
import { prisma } from "@/lib/prisma";
import { commentScopeFilter } from "@/lib/api-helpers";
import { formatPlaceKey, parseLatLngQuery } from "@/lib/place-key";
import { isValidTxId, normalizeTxId } from "@/lib/chain-tx";
import { parseSupportedChainId } from "@/lib/evm-chains";
import {
  apexHostCandidates,
  decodeHostnameParam,
  stripWww,
  targetUrlMatchesHost,
} from "@/lib/hostname";
import { isValidKalshiTicker } from "@/lib/kalshi-market";
import { normalizePageUrl } from "@/lib/page-url";
import { normalizeUrlTarget, targetHash } from "@/lib/protocol/target";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";

export async function GET(req: NextRequest) {
  const rl = await checkRateLimit(`me:comment-votes:${getClientIp(req)}`, 120, 60);
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds);
  }

  const user = await getAuthedDbUser(req.headers.get("authorization"));
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const hostname = req.nextUrl.searchParams.get("hostname");
  const pageUrl = normalizePageUrl(req.nextUrl.searchParams.get("pageUrl"));
  const placeLat = req.nextUrl.searchParams.get("placeLat");
  const placeLng = req.nextUrl.searchParams.get("placeLng");
  const memeId = req.nextUrl.searchParams.get("memeId");
  const podcastId = req.nextUrl.searchParams.get("podcastId");
  const starOid = req.nextUrl.searchParams.get("starOid");
  const kalshiTicker = req.nextUrl.searchParams.get("kalshiTicker");

  if (hostname) {
    const host = decodeHostnameParam(hostname);
    if (!host) {
      return NextResponse.json({ error: "Invalid hostname encoding" }, { status: 400 });
    }
    const candidates = apexHostCandidates(host);
    const domain = await prisma.domain.findFirst({
      where: { hostname: { in: candidates } },
      orderBy: { createdAt: "asc" },
    });
    if (!domain) {
      return NextResponse.json({ error: "Domain not found" }, { status: 404 });
    }

    const apex = stripWww(domain.hostname);
    const normalizedPageTarget = pageUrl ? normalizeUrlTarget(pageUrl) : null;
    const pageTargetHash = pageUrl ? targetHash("url", pageUrl) : null;

    const protocolCommentWhere: Prisma.ProtocolCommentWhereInput =
      pageUrl && normalizedPageTarget && pageTargetHash
        ? {
            hidden: false,
            targetType: "url",
            OR: [
              { targetHash: pageTargetHash },
              { targetId: normalizedPageTarget },
              ...(pageUrl !== normalizedPageTarget ? [{ targetId: pageUrl }] : []),
            ],
          }
        : {
            hidden: false,
            targetType: "url",
            targetId: { contains: apex, mode: "insensitive" },
          };

    const [votes, protoVotes] = await Promise.all([
      prisma.commentVote.findMany({
        where: {
          userId: user.id,
          comment: {
            ...commentScopeFilter("domainId", domain.id),
            ...(pageUrl ? { pageUrl } : {}),
          },
        },
        select: { commentId: true },
      }),
      prisma.protocolCommentVote.findMany({
        where: {
          userId: user.id,
          voteType: "up",
          comment: protocolCommentWhere,
        },
        select: {
          commentId: true,
          comment: { select: { targetId: true, targetHash: true } },
        },
      }),
    ]);

    const matchingProtoIds = protoVotes
      .filter((v) => {
        if (!targetUrlMatchesHost(v.comment.targetId, apex)) return false;
        if (pageUrl && normalizedPageTarget && pageTargetHash) {
          return (
            v.comment.targetHash === pageTargetHash ||
            v.comment.targetId === pageUrl ||
            normalizeUrlTarget(v.comment.targetId) === normalizedPageTarget
          );
        }
        return true;
      })
      .map((v) => v.commentId);

    const commentIds = Array.from(
      new Set([...votes.map((v) => v.commentId), ...matchingProtoIds])
    );
    return NextResponse.json({ commentIds });
  }

  const coords = parseLatLngQuery(placeLat ?? undefined, placeLng ?? undefined);
  if (coords) {
    const placeKey = formatPlaceKey(coords.lat, coords.lng);
    const place = await prisma.mapPlace.findUnique({ where: { placeKey } });
    if (!place) {
      return NextResponse.json({ commentIds: [] });
    }
    const votes = await prisma.commentVote.findMany({
      where: {
        userId: user.id,
        comment: commentScopeFilter("mapPlaceId", place.id),
      },
      select: { commentId: true },
    });
    return NextResponse.json({ commentIds: votes.map((v) => v.commentId) });
  }

  if (memeId && memeId.trim().length > 0) {
    const meme = await prisma.meme.findUnique({
      where: { id: memeId.trim() },
    });
    if (!meme) {
      return NextResponse.json({ commentIds: [] });
    }
    const votes = await prisma.commentVote.findMany({
      where: {
        userId: user.id,
        comment: commentScopeFilter("memeId", meme.id),
      },
      select: { commentId: true },
    });
    return NextResponse.json({ commentIds: votes.map((v) => v.commentId) });
  }

  if (podcastId && podcastId.trim().length > 0) {
    const podcast = await prisma.podcast.findUnique({
      where: { id: podcastId.trim() },
    });
    if (!podcast) {
      return NextResponse.json({ commentIds: [] });
    }
    const votes = await prisma.commentVote.findMany({
      where: {
        userId: user.id,
        comment: commentScopeFilter("podcastId", podcast.id),
      },
      select: { commentId: true },
    });
    return NextResponse.json({ commentIds: votes.map((v) => v.commentId) });
  }

  if (starOid && starOid.trim().length > 0) {
    const star = await prisma.starObject.findUnique({
      where: { simbadOid: starOid.trim() },
    });
    if (!star) {
      return NextResponse.json({ commentIds: [] });
    }
    const votes = await prisma.commentVote.findMany({
      where: {
        userId: user.id,
        comment: commentScopeFilter("starObjectId", star.id),
      },
      select: { commentId: true },
    });
    return NextResponse.json({ commentIds: votes.map((v) => v.commentId) });
  }

  if (kalshiTicker && isValidKalshiTicker(kalshiTicker.trim())) {
    const km = await prisma.kalshiMarket.findUnique({
      where: { ticker: kalshiTicker.trim() },
    });
    if (!km) {
      return NextResponse.json({ commentIds: [] });
    }
    const votes = await prisma.commentVote.findMany({
      where: {
        userId: user.id,
        comment: commentScopeFilter("kalshiMarketId", km.id),
      },
      select: { commentId: true },
    });
    return NextResponse.json({ commentIds: votes.map((v) => v.commentId) });
  }

  const txChainId = parseSupportedChainId(req.nextUrl.searchParams.get("txChainId"));
  const txHashParam = (req.nextUrl.searchParams.get("txHash") ?? "").trim();
  if (txChainId !== null && isValidTxId(txChainId, txHashParam)) {
    const txHash = normalizeTxId(txChainId, txHashParam);
    const ct = await prisma.chainTransaction.findUnique({
      where: {
        chainId_txHash: { chainId: txChainId, txHash },
      },
    });
    if (!ct) {
      return NextResponse.json({ commentIds: [] });
    }
    const votes = await prisma.commentVote.findMany({
      where: {
        userId: user.id,
        comment: commentScopeFilter("chainTransactionId", ct.id),
      },
      select: { commentId: true },
    });
    return NextResponse.json({ commentIds: votes.map((v) => v.commentId) });
  }

  return NextResponse.json(
    {
      error:
        "Provide hostname, placeLat+placeLng, memeId, podcastId, starOid, kalshiTicker, or txChainId+txHash",
    },
    { status: 400 }
  );
}
