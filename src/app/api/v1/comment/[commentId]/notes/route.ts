import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getAuthedDbUser } from "@/lib/auth-user";
import { withV1Cors, v1CorsHeaders } from "@/lib/protocol/cors";

const MIN_REPUTATION_FOR_NOTE = 5;

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: v1CorsHeaders(null) });
}

/** LATENT — Community Notes list (no product UI). */
export async function GET(
  req: NextRequest,
  context: { params: Promise<{ commentId: string }> },
) {
  const origin = req.headers.get("origin");
  const { commentId } = await context.params;
  const status = req.nextUrl.searchParams.get("status")?.trim();

  const notes = await prisma.protocolCommunityNote.findMany({
    where: {
      targetCommentId: commentId,
      ...(status ? { status } : {}),
    },
    orderBy: { createdAt: "desc" },
    take: 50,
  });

  return withV1Cors(NextResponse.json({ commentId, notes, latent: true }), origin);
}

/** LATENT — create Community Note (backend only, reputation-gated). */
export async function POST(
  req: NextRequest,
  context: { params: Promise<{ commentId: string }> },
) {
  const origin = req.headers.get("origin");
  const { commentId } = await context.params;
  const user = await getAuthedDbUser(req.headers.get("authorization"));
  if (!user) {
    return withV1Cors(NextResponse.json({ error: "Unauthorized" }, { status: 401 }), origin);
  }

  if (user.protocolReputationScore < MIN_REPUTATION_FOR_NOTE) {
    return withV1Cors(
      NextResponse.json({ error: "Insufficient reputation for community notes" }, { status: 403 }),
      origin,
    );
  }

  const body = (await req.json().catch(() => null)) as {
    noteBody?: string;
    sources?: string[];
    claimHash?: string;
  } | null;

  if (!body?.noteBody?.trim()) {
    return withV1Cors(NextResponse.json({ error: "noteBody required" }, { status: 400 }), origin);
  }

  const comment = await prisma.protocolComment.findUnique({
    where: { id: commentId },
    select: { id: true, appId: true, authorWallet: true },
  });
  if (!comment) {
    return withV1Cors(NextResponse.json({ error: "Comment not found" }, { status: 404 }), origin);
  }

  if (!user.walletAddress) {
    return withV1Cors(NextResponse.json({ error: "Wallet required" }, { status: 400 }), origin);
  }

  const note = await prisma.protocolCommunityNote.create({
    data: {
      appId: comment.appId,
      targetCommentId: commentId,
      noteBody: body.noteBody.trim(),
      sources: body.sources ?? [],
      claimHash: body.claimHash ?? null,
      authorWallet: user.walletAddress,
      userId: user.id,
      reputationWeight: user.protocolReputationScore,
      status: "pending",
    },
  });

  return withV1Cors(NextResponse.json({ note, latent: true }, { status: 201 }), origin);
}
