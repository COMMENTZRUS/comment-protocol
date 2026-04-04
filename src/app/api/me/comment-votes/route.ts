import { NextRequest, NextResponse } from "next/server";
import { getAuthedDbUser } from "@/lib/auth-user";
import { prisma } from "@/lib/prisma";
import { formatPlaceKey, parseLatLngQuery } from "@/lib/place-key";

function normalizeHostname(raw: string) {
  return decodeURIComponent(raw).toLowerCase();
}

export async function GET(req: NextRequest) {
  const user = await getAuthedDbUser(req.headers.get("authorization"));
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const hostname = req.nextUrl.searchParams.get("hostname");
  const placeLat = req.nextUrl.searchParams.get("placeLat");
  const placeLng = req.nextUrl.searchParams.get("placeLng");
  const starOid = req.nextUrl.searchParams.get("starOid");

  if (hostname) {
    const host = normalizeHostname(hostname);
    const domain = await prisma.domain.findUnique({ where: { hostname: host } });
    if (!domain) {
      return NextResponse.json({ error: "Domain not found" }, { status: 404 });
    }
    const votes = await prisma.commentVote.findMany({
      where: {
        userId: user.id,
        comment: {
          domainId: domain.id,
          mapPlaceId: null,
          starObjectId: null,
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
        },
      },
      select: { commentId: true },
    });
    return NextResponse.json({ commentIds: votes.map((v) => v.commentId) });
  }

  if (starOid && /^\d+$/.test(starOid)) {
    const star = await prisma.starObject.findUnique({
      where: { simbadOid: starOid },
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
        },
      },
      select: { commentId: true },
    });
    return NextResponse.json({ commentIds: votes.map((v) => v.commentId) });
  }

  return NextResponse.json(
    { error: "Provide hostname, placeLat+placeLng, or starOid" },
    { status: 400 }
  );
}
