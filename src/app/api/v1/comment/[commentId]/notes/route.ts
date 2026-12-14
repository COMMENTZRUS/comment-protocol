import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getAuthedDbUser } from "@/lib/auth-user";
import { v1CorsHeaders, v1CorsPreflight, withV1Cors } from "@/lib/protocol/cors";
import { NOTE_STATUSES } from "@/lib/protocol/community-notes";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";

const MIN_REPUTATION_FOR_NOTE = 5;
const MAX_NOTE_BODY_LENGTH = 2000;
const MAX_NOTE_SOURCES = 10;
const MAX_SOURCE_URL_LENGTH = 2048;

function validateSources(raw: unknown): string[] | null {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > MAX_NOTE_SOURCES) return null;
  const normalized: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") return null;
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > MAX_SOURCE_URL_LENGTH) return null;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== "https:") return null;
      normalized.push(parsed.toString());
    } catch {
      return null;
    }
  }
  return normalized;
}

export async function OPTIONS(req: NextRequest) {
  return v1CorsPreflight(req);
}

/** LATENT — Community Notes list (no product UI). */
export async function GET(
  req: NextRequest,
  context: { params: Promise<{ commentId: string }> },
) {
  const origin = req.headers.get("origin");
  const { commentId } = await context.params;
  const status = req.nextUrl.searchParams.get("status")?.trim();

  if (status && !NOTE_STATUSES.has(status)) {
    return withV1Cors(NextResponse.json({ error: "Invalid status filter" }, { status: 400 }), origin);
  }

  const comment = await prisma.protocolComment.findUnique({
    where: { id: commentId },
    select: { id: true, hidden: true },
  });
  if (!comment || comment.hidden) {
    return withV1Cors(NextResponse.json({ error: "Comment not found" }, { status: 404 }), origin);
  }

  const notes = await prisma.protocolCommunityNote.findMany({
    where: {
      targetCommentId: commentId,
      ...(status ? { status } : {}),
    },
    orderBy: { createdAt: "desc" },
    take: 50,
    select: {
      id: true,
      appId: true,
      targetCommentId: true,
      claimHash: true,
      noteBody: true,
      sources: true,
      authorWallet: true,
      reputationWeight: true,
      status: true,
      createdAt: true,
    },
  });

  return withV1Cors(NextResponse.json({ commentId, notes, latent: true }), origin);
}

/** LATENT — create Community Note (backend only, reputation-gated). */
export async function POST(
  req: NextRequest,
  context: { params: Promise<{ commentId: string }> },
) {
  const origin = req.headers.get("origin");
  const rl = await checkRateLimit(`v1:comment:notes:${getClientIp(req)}`, 20, 60);
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds, v1CorsHeaders(origin));
  }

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
    noteBody?: unknown;
    sources?: unknown;
    claimHash?: unknown;
  } | null;

  const noteBody = typeof body?.noteBody === "string" ? body.noteBody.trim() : "";
  if (!noteBody || noteBody.length > MAX_NOTE_BODY_LENGTH) {
    return withV1Cors(
      NextResponse.json(
        { error: `noteBody must be 1–${MAX_NOTE_BODY_LENGTH} characters` },
        { status: 400 },
      ),
      origin,
    );
  }

  const sources = validateSources(body?.sources);
  if (sources === null) {
    return withV1Cors(
      NextResponse.json(
        { error: `sources must be an array of at most ${MAX_NOTE_SOURCES} https:// URLs` },
        { status: 400 },
      ),
      origin,
    );
  }

  const claimHash =
    typeof body?.claimHash === "string" && body.claimHash.trim().length > 0
      ? body.claimHash.trim().slice(0, 128)
      : null;

  const comment = await prisma.protocolComment.findUnique({
    where: { id: commentId },
    select: { id: true, appId: true, authorWallet: true, hidden: true },
  });
  if (!comment || comment.hidden) {
    return withV1Cors(NextResponse.json({ error: "Comment not found" }, { status: 404 }), origin);
  }

  if (!user.walletAddress) {
    return withV1Cors(NextResponse.json({ error: "Wallet required" }, { status: 400 }), origin);
  }

  const note = await prisma.protocolCommunityNote.create({
    data: {
      appId: comment.appId,
      targetCommentId: commentId,
      noteBody,
      sources,
      claimHash,
      authorWallet: user.walletAddress,
      userId: user.id,
      reputationWeight: user.protocolReputationScore,
      status: "pending",
    },
    select: {
      id: true,
      appId: true,
      targetCommentId: true,
      claimHash: true,
      noteBody: true,
      sources: true,
      authorWallet: true,
      reputationWeight: true,
      status: true,
      createdAt: true,
    },
  });

  return withV1Cors(NextResponse.json({ note, latent: true }, { status: 201 }), origin);
}
