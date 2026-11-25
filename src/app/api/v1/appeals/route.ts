import { NextRequest, NextResponse } from "next/server";
import { getAuthedDbUser } from "@/lib/auth-user";
import { withV1Cors, v1CorsHeaders } from "@/lib/protocol/cors";
import { prisma } from "@/lib/prisma";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";

const MAX_APPEAL_REASON_LENGTH = 2000;

export async function OPTIONS(req: NextRequest) {
  return new NextResponse(null, { status: 204, headers: v1CorsHeaders(req.headers.get("origin")) });
}

/** LATENT — record appeal; no UI until MODERATION_UI_ENABLED. */
export async function POST(req: NextRequest) {
  const origin = req.headers.get("origin");
  const ip = getClientIp(req);
  const rl = await checkRateLimit(`appeals:${ip}`, 10, 60);
  if (!rl.allowed) {
    return withV1Cors(rateLimitResponse(rl.retryAfterSeconds), origin);
  }

  const user = await getAuthedDbUser(req.headers.get("authorization"));
  if (!user?.walletAddress) {
    return withV1Cors(NextResponse.json({ error: "Unauthorized" }, { status: 401 }), origin);
  }

  const body = (await req.json().catch(() => null)) as {
    commentId?: string;
    reason?: string;
  } | null;

  const commentId = typeof body?.commentId === "string" ? body.commentId.trim() : "";
  const reason = typeof body?.reason === "string" ? body.reason.trim() : "";

  if (!commentId || !reason) {
    return withV1Cors(NextResponse.json({ error: "commentId and reason required" }, { status: 400 }), origin);
  }
  if (reason.length > MAX_APPEAL_REASON_LENGTH) {
    return withV1Cors(
      NextResponse.json({ error: `reason must be at most ${MAX_APPEAL_REASON_LENGTH} characters` }, { status: 400 }),
      origin,
    );
  }

  const comment = await prisma.protocolComment.findUnique({
    where: { id: commentId },
    select: { id: true, userId: true, authorWallet: true, hidden: true },
  });
  if (!comment) {
    return withV1Cors(NextResponse.json({ error: "Comment not found" }, { status: 404 }), origin);
  }

  const isAuthor =
    comment.userId === user.id ||
    Boolean(user.walletAddress && comment.authorWallet === user.walletAddress);
  if (!isAuthor) {
    return withV1Cors(NextResponse.json({ error: "Forbidden" }, { status: 403 }), origin);
  }

  if (comment.hidden !== true) {
    return withV1Cors(NextResponse.json({ error: "Only hidden comments can be appealed" }, { status: 400 }), origin);
  }

  const existingOpen = await prisma.protocolAppeal.findFirst({
    where: {
      commentId,
      appellantWallet: user.walletAddress,
      status: "open",
    },
    select: { id: true },
  });
  if (existingOpen) {
    return withV1Cors(
      NextResponse.json({ error: "An open appeal already exists for this comment" }, { status: 409 }),
      origin,
    );
  }

  const appeal = await prisma.protocolAppeal.create({
    data: {
      commentId,
      appellantWallet: user.walletAddress,
      reason,
      status: "open",
    },
  });

  return withV1Cors(NextResponse.json({ appeal, latent: true }, { status: 201 }), origin);
}
