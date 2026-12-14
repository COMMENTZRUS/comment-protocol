import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import {
  commentScopeData,
  fetchScopedComments,
  parseCommentPostRequest,
  verifyParentInScope,
} from "@/lib/api-helpers";
import { findMapPlace, upsertMapPlace } from "@/lib/map-place";
import { parseLatLngQuery, roundCoord } from "@/lib/place-key";

export const dynamic = "force-dynamic";

function parseStrictCoord(v: unknown): number {
  if (typeof v === "number") return v;
  if (typeof v === "string") {
    const t = v.trim();
    return t.length > 0 ? Number(t) : Number.NaN;
  }
  return Number.NaN;
}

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
  const { tree } = await fetchScopedComments("mapPlaceId", place.id);
  return NextResponse.json({
    place: {
      id: place.id,
      placeKey: place.placeKey,
      lat: place.lat,
      lng: place.lng,
      label: place.label,
    },
    comments: tree,
  });
}

export async function POST(req: NextRequest) {
  const parsedReq = await parseCommentPostRequest(req, {
    rateLimitPrefix: "places:comments:post",
    limit: 30,
    windowSec: 60,
  });
  if (!parsedReq.ok) {
    return parsedReq.response;
  }
  const { user: authedUser, payload, body: text, parentId } = parsedReq;

  const lat = parseStrictCoord(payload.lat);
  const lng = parseStrictCoord(payload.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
    return NextResponse.json({ error: "lat and lng required" }, { status: 400 });
  }
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    return NextResponse.json({ error: "Invalid coordinates" }, { status: 400 });
  }
  const label = typeof payload.label === "string" ? payload.label : undefined;

  const place = await upsertMapPlace(roundCoord(lat), roundCoord(lng), label);

  if (parentId) {
    const validParent = await verifyParentInScope("mapPlaceId", place.id, parentId);
    if (!validParent) {
      return NextResponse.json({ error: "Parent comment not found" }, { status: 400 });
    }
  }

  const comment = await prisma.comment.create({
    data: {
      ...commentScopeData("mapPlaceId", place.id),
      userId: authedUser.id,
      parentId,
      body: text,
      score: 1,
    },
  });

  return NextResponse.json({ id: comment.id }, { status: 201 });
}
