import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getAuthedDbUser } from "@/lib/auth-user";
import { buildCommentTree } from "@/lib/comments";
import { findMapPlace, upsertMapPlace } from "@/lib/map-place";
import { parseLatLngQuery, roundCoord } from "@/lib/place-key";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";

const MAX_BODY = 8000;

export async function GET(req: NextRequest) {
  const parsed = parseLatLngQuery(
    req.nextUrl.searchParams.get("lat") ?? undefined,
    req.nextUrl.searchParams.get("lng") ?? undefined
  );
  if (!parsed) {
    return NextResponse.json({ error: "lat and lng required" }, { status: 400 });
  }
  const place = await findMapPlace(parsed.lat, parsed.lng);
  if (!place) {
    return NextResponse.json({ place: null, comments: [] });
  }
  const rows = await prisma.comment.findMany({
    where: {
      mapPlaceId: place.id,
      domainId: null,
      starObjectId: null,
      kalshiMarketId: null,
      chainTransactionId: null,
    },
    include: { user: { select: { id: true, username: true, karma: true } } },
    orderBy: { createdAt: "asc" },
    take: 500,
  });
  return NextResponse.json({
    place: {
      id: place.id,
      placeKey: place.placeKey,
      lat: place.lat,
      lng: place.lng,
      label: place.label,
    },
    comments: buildCommentTree(rows),
  });
}

export async function POST(req: NextRequest) {
  const rl = await checkRateLimit(`places:comments:post:${getClientIp(req)}`, 30, 60);
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds);
  }

  const authedUser = await getAuthedDbUser(req.headers.get("authorization"));
  if (!authedUser) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }
  if (typeof body !== "object" || body === null) {
    return NextResponse.json({ error: "Invalid body" }, { status: 400 });
  }
  const b = body as {
    lat?: unknown;
    lng?: unknown;
    body?: unknown;
    parentId?: unknown;
    label?: unknown;
  };
  const lat = typeof b.lat === "number" ? b.lat : Number(b.lat);
  const lng = typeof b.lng === "number" ? b.lng : Number(b.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
    return NextResponse.json({ error: "lat and lng required" }, { status: 400 });
  }
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    return NextResponse.json({ error: "Invalid coordinates" }, { status: 400 });
  }
  if (typeof b.body !== "string") {
    return NextResponse.json({ error: "Expected body string" }, { status: 400 });
  }
  const text = b.body.trim();
  const parentIdRaw = b.parentId;
  const parentId =
    typeof parentIdRaw === "string" && parentIdRaw.length > 0 ? parentIdRaw : null;
  const label = typeof b.label === "string" ? b.label : undefined;

  if (text.length === 0 || text.length > MAX_BODY) {
    return NextResponse.json(
      { error: `Body must be 1–${MAX_BODY} characters` },
      { status: 400 }
    );
  }

  const place = await upsertMapPlace(roundCoord(lat), roundCoord(lng), label);

  if (parentId) {
    const parent = await prisma.comment.findFirst({
      where: {
        id: parentId,
        mapPlaceId: place.id,
        domainId: null,
        starObjectId: null,
        kalshiMarketId: null,
        chainTransactionId: null,
      },
    });
    if (!parent) {
      return NextResponse.json({ error: "Parent comment not found" }, { status: 400 });
    }
  }

  const comment = await prisma.comment.create({
    data: {
      mapPlaceId: place.id,
      domainId: null,
      starObjectId: null,
      kalshiMarketId: null,
      chainTransactionId: null,
      userId: authedUser.id,
      parentId,
      body: text,
      score: 1,
    },
  });

  return NextResponse.json({ id: comment.id }, { status: 201 });
}
