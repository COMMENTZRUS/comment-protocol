import { NextRequest, NextResponse } from "next/server";
import { getAuthedDbUser } from "@/lib/auth-user";
import { prisma } from "@/lib/prisma";
import { formatPlaceKey, parseLatLngQuery } from "@/lib/place-key";
import { isValidTxId, normalizeTxId } from "@/lib/chain-tx";
import { isSupportedTxChainId } from "@/lib/evm-chains";
import { normalizePageUrl } from "@/lib/page-url";

function normalizeHostname(raw: string): string | null {
  try {
    return decodeURIComponent(raw).toLowerCase();
  } catch {
    return null;
  }
}

export async function GET(req: NextRequest) {
  const user = await getAuthedDbUser(req.headers.get("authorization"));
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const hostname = req.nextUrl.searchParams.get("hostname");
  const pageUrl = normalizePageUrl(req.nextUrl.searchParams.get("pageUrl"));
  const placeLat = req.nextUrl.searchParams.get("placeLat");
  const placeLng = req.nextUrl.searchParams.get("placeLng");
  const podcastId = req.nextUrl.searchParams.get("podcastId");
  const starOid = req.nextUrl.searchParams.get("starOid");
  const kalshiTicker = req.nextUrl.searchParams.get("kalshiTicker");

  if (hostname) {
    const host = normalizeHostname(hostname);
    if (!host) {
      return NextResponse.json({ error: "Invalid hostname encoding" }, { status: 400 });
    }
    const domain = await prisma.domain.findUnique({ where: { hostname: host } });
    if (!domain) {
      return NextResponse.json({ error: "Domain not found" }, { status: 404 });
    }
    const votes = await prisma.commentVote.findMany({
      where: {
        userId: user.id,
        comment: {
          domainId: domain.id,
          ...(pageUrl ? { pageUrl } : {}),
          mapPlaceId: null,
          starObjectId: null,
          kalshiMarketId: null,
          chainTransactionId: null,
        },
      },
      select: { commentId: true },
    });
    return NextResponse.json({ commentIds: votes.map((v) => v.commentId) });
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
        comment: {
          mapPlaceId: place.id,
          domainId: null,
          starObjectId: null,
          kalshiMarketId: null,
          chainTransactionId: null,
        },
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
        comment: {
          podcastId: podcast.id,
          domainId: null,
          mapPlaceId: null,
          starObjectId: null,
          kalshiMarketId: null,
          chainTransactionId: null,
        },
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
        comment: {
          starObjectId: star.id,
          domainId: null,
          mapPlaceId: null,
          kalshiMarketId: null,
          chainTransactionId: null,
        },
      },
      select: { commentId: true },
    });
    return NextResponse.json({ commentIds: votes.map((v) => v.commentId) });
  }

  if (kalshiTicker && /^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/.test(kalshiTicker.trim())) {
    const km = await prisma.kalshiMarket.findUnique({
      where: { ticker: kalshiTicker.trim() },
    });
    if (!km) {
      return NextResponse.json({ commentIds: [] });
    }
    const votes = await prisma.commentVote.findMany({
      where: {
        userId: user.id,
        comment: {
          kalshiMarketId: km.id,
          domainId: null,
          mapPlaceId: null,
          starObjectId: null,
          chainTransactionId: null,
        },
      },
      select: { commentId: true },
    });
    return NextResponse.json({ commentIds: votes.map((v) => v.commentId) });
  }

  const txChainIdRaw = req.nextUrl.searchParams.get("txChainId");
  const txHashParam = (req.nextUrl.searchParams.get("txHash") ?? "").trim();
  const txChainId =
    txChainIdRaw != null ? Number.parseInt(txChainIdRaw, 10) : NaN;
  if (
    Number.isFinite(txChainId) &&
    isSupportedTxChainId(txChainId) &&
    isValidTxId(txChainId, txHashParam)
  ) {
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
        comment: {
          chainTransactionId: ct.id,
          domainId: null,
          mapPlaceId: null,
          starObjectId: null,
          kalshiMarketId: null,
        },
      },
      select: { commentId: true },
    });
    return NextResponse.json({ commentIds: votes.map((v) => v.commentId) });
  }

  return NextResponse.json(
    {
      error:
        "Provide hostname, placeLat+placeLng, podcastId, starOid, kalshiTicker, or txChainId+txHash",
    },
    { status: 400 }
  );
}
