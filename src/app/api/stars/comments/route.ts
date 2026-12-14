import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import {
  commentScopeData,
  fetchScopedComments,
  parseCommentPostRequest,
  verifyParentInScope,
} from "@/lib/api-helpers";
import { ensureStarObjectByOid } from "@/lib/star-object";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const oid = (req.nextUrl.searchParams.get("oid") ?? "").trim();
  if (!oid || oid.length > 128) {
    return NextResponse.json({ error: "oid required" }, { status: 400 });
  }
  const star = await prisma.starObject.findUnique({ where: { simbadOid: oid } });
  if (!star) {
    return NextResponse.json({ star: null, comments: [] });
  }
  const { tree } = await fetchScopedComments("starObjectId", star.id);
  return NextResponse.json({
    star: {
      id: star.id,
      simbadOid: star.simbadOid,
      mainId: star.mainId,
      raDeg: star.raDeg,
      decDeg: star.decDeg,
      otype: star.otype,
    },
    comments: tree,
  });
}

export async function POST(req: NextRequest) {
  const parsedReq = await parseCommentPostRequest(req, {
    rateLimitPrefix: "stars:comments:post",
    limit: 30,
    windowSec: 60,
  });
  if (!parsedReq.ok) {
    return parsedReq.response;
  }
  const { user: authedUser, payload, body: text, parentId } = parsedReq;

  const oid = typeof payload.oid === "string" ? payload.oid.trim() : "";
  if (!oid || oid.length > 128) {
    return NextResponse.json({ error: "oid required" }, { status: 400 });
  }

  let star;
  try {
    star = await ensureStarObjectByOid(oid);
  } catch {
    return NextResponse.json(
      { error: "SIMBAD astronomical catalog temporarily unavailable" },
      { status: 502 }
    );
  }
  if (!star) {
    return NextResponse.json({ error: "Object not found" }, { status: 404 });
  }

  if (parentId) {
    const validParent = await verifyParentInScope("starObjectId", star.id, parentId);
    if (!validParent) {
      return NextResponse.json({ error: "Parent comment not found" }, { status: 400 });
    }
  }

  const comment = await prisma.comment.create({
    data: {
      ...commentScopeData("starObjectId", star.id),
      userId: authedUser.id,
      parentId,
      body: text,
      score: 1,
    },
  });

  return NextResponse.json({ id: comment.id }, { status: 201 });
}
