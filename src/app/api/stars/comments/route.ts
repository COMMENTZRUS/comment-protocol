import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getAuthedDbUser } from "@/lib/auth-user";
import { buildCommentTree } from "@/lib/comments";
import { ensureStarObjectByOid } from "@/lib/star-object";

export const dynamic = "force-dynamic";

const MAX_BODY = 8000;

export async function GET(req: NextRequest) {
  const oid = req.nextUrl.searchParams.get("oid") ?? "";
  if (!/^\d+$/.test(oid)) {
    return NextResponse.json({ error: "oid required (numeric SIMBAD id)" }, { status: 400 });
  }
  const star = await ensureStarObjectByOid(oid);
  if (!star) {
    return NextResponse.json({ error: "Star not found in SIMBAD" }, { status: 404 });
  }
  const rows = await prisma.comment.findMany({
    where: {
      starObjectId: star.id,
      domainId: null,
      mapPlaceId: null,
      kalshiMarketId: null,
      chainTransactionId: null,
    },
    include: { user: true },
    orderBy: { createdAt: "asc" },
  });
  return NextResponse.json({
    star: {
      id: star.id,
      simbadOid: star.simbadOid,
      mainId: star.mainId,
      raDeg: star.raDeg,
      decDeg: star.decDeg,
      otype: star.otype,
    },
    comments: buildCommentTree(rows),
  });
}

export async function POST(req: NextRequest) {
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
    oid?: unknown;
    body?: unknown;
    parentId?: unknown;
  };
  const oid = typeof b.oid === "string" ? b.oid : "";
  if (!/^\d+$/.test(oid)) {
    return NextResponse.json({ error: "oid required (numeric SIMBAD id)" }, { status: 400 });
  }
  if (typeof b.body !== "string") {
    return NextResponse.json({ error: "Expected body string" }, { status: 400 });
  }
  const text = b.body.trim();
  const parentIdRaw = b.parentId;
  const parentId =
    typeof parentIdRaw === "string" && parentIdRaw.length > 0 ? parentIdRaw : null;

  if (text.length === 0 || text.length > MAX_BODY) {
    return NextResponse.json(
      { error: `Body must be 1–${MAX_BODY} characters` },
      { status: 400 }
    );
  }

  const star = await ensureStarObjectByOid(oid);
  if (!star) {
    return NextResponse.json({ error: "Star not found in SIMBAD" }, { status: 404 });
  }

  if (parentId) {
    const parent = await prisma.comment.findFirst({
      where: {
        id: parentId,
        starObjectId: star.id,
        domainId: null,
        mapPlaceId: null,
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
      starObjectId: star.id,
      domainId: null,
      mapPlaceId: null,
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
