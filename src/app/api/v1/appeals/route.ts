import { NextRequest, NextResponse } from "next/server";
import { getAuthedDbUser } from "@/lib/auth-user";
import { withV1Cors, v1CorsHeaders } from "@/lib/protocol/cors";
import { prisma } from "@/lib/prisma";

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: v1CorsHeaders(null) });
}

/** LATENT — record appeal; no UI until MODERATION_UI_ENABLED. */
export async function POST(req: NextRequest) {
  const origin = req.headers.get("origin");
  const user = await getAuthedDbUser(req.headers.get("authorization"));
  if (!user?.walletAddress) {
    return withV1Cors(NextResponse.json({ error: "Unauthorized" }, { status: 401 }), origin);
  }

  const body = (await req.json().catch(() => null)) as {
    commentId?: string;
    reason?: string;
  } | null;

  if (!body?.commentId || !body.reason?.trim()) {
    return withV1Cors(NextResponse.json({ error: "commentId and reason required" }, { status: 400 }), origin);
  }

  const comment = await prisma.protocolComment.findUnique({
    where: { id: body.commentId },
    select: { id: true },
  });
  if (!comment) {
    return withV1Cors(NextResponse.json({ error: "Comment not found" }, { status: 404 }), origin);
  }

  const appeal = await prisma.protocolAppeal.create({
    data: {
      commentId: body.commentId,
      appellantWallet: user.walletAddress,
      reason: body.reason.trim(),
      status: "open",
    },
  });

  return withV1Cors(NextResponse.json({ appeal, latent: true }, { status: 201 }), origin);
}
