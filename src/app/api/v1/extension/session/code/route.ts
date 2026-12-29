import { createHash, randomBytes } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import {
  extensionBearerRejectedResponse,
  getAuthedPrivyUser,
  isExtensionBearerRejected,
} from "@/lib/auth-user";
import { prisma } from "@/lib/prisma";
import {
  firstPartyCorsHeaders,
  firstPartyCorsPreflight,
  withFirstPartyCors,
} from "@/lib/protocol/cors";
import { isValidSolanaPubkey } from "@/lib/protocol/signature";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";

const AUTH_CODE_TTL_MS = 60_000;

export async function OPTIONS(req: NextRequest) {
  return firstPartyCorsPreflight(req);
}

async function checkExtPubkeyCollision(
  user: { id: string; walletAddress: string | null },
  extPubkey: string,
): Promise<string | null> {
  const existingWalletOwner = await prisma.user.findUnique({
    where: { walletAddress: extPubkey },
    select: { id: true },
  });
  if (existingWalletOwner && existingWalletOwner.id !== user.id) {
    return "This public key is already linked to another account.";
  }

  const nullableOwnerConflict =
    user.walletAddress === extPubkey
      ? { userId: { not: null }, NOT: { userId: user.id } }
      : { OR: [{ userId: null }, { userId: { not: user.id } }] };

  const [
    conflictingComment,
    conflictingVote,
    conflictingStake,
    conflictingNote,
  ] = await Promise.all([
    prisma.protocolComment.findFirst({
      where: { authorWallet: extPubkey, ...nullableOwnerConflict },
      select: { id: true },
    }),
    prisma.protocolCommentVote.findFirst({
      where: { voterWallet: extPubkey, userId: { not: user.id } },
      select: { id: true },
    }),
    prisma.protocolStakedClaim.findFirst({
      where: { stakerWallet: extPubkey, ...nullableOwnerConflict },
      select: { id: true },
    }),
    prisma.protocolCommunityNote.findFirst({
      where: { authorWallet: extPubkey, ...nullableOwnerConflict },
      select: { id: true },
    }),
  ]);

  if (conflictingComment) {
    return "This public key is already associated with another author's comments.";
  }
  if (conflictingVote) {
    return "This public key is already associated with another user's votes.";
  }
  if (conflictingStake) {
    return "This public key is already associated with another user's staked claims.";
  }
  if (conflictingNote) {
    return "This public key is already associated with another user's community notes.";
  }
  return null;
}

export async function POST(req: NextRequest) {
  const origin = req.headers.get("origin");
  try {
    const rl = await checkRateLimit(`ext-session-code:${getClientIp(req)}`, 20, 60, {
      failClosed: true,
    });
    if (!rl.allowed) {
      return rateLimitResponse(rl.retryAfterSeconds, firstPartyCorsHeaders(origin));
    }

    const authHeader = req.headers.get("authorization");
    if (isExtensionBearerRejected(authHeader)) {
      return extensionBearerRejectedResponse(firstPartyCorsHeaders(origin));
    }

    const user = await getAuthedPrivyUser(authHeader);
    if (!user) {
      return withFirstPartyCors(
        NextResponse.json({ error: "Unauthorized" }, { status: 401 }),
        origin,
      );
    }

    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return withFirstPartyCors(
        NextResponse.json({ error: "Invalid JSON" }, { status: 400 }),
        origin,
      );
    }

    const bodyObj =
      typeof body === "object" && body !== null
        ? (body as Record<string, unknown>)
        : {};

    const extPubkey =
      typeof bodyObj.extPubkey === "string" ? bodyObj.extPubkey.trim() : "";
    const state =
      typeof bodyObj.state === "string" ? bodyObj.state.trim() : "";

    if (!isValidSolanaPubkey(extPubkey)) {
      return withFirstPartyCors(
        NextResponse.json(
          { error: "Valid Ed25519 public key (extPubkey) is required." },
          { status: 400 },
        ),
        origin,
      );
    }

    if (state.length < 16 || state.length > 128 || /[\r\n\0]/.test(state)) {
      return withFirstPartyCors(
        NextResponse.json(
          { error: "Valid state parameter (16–128 characters) is required." },
          { status: 400 },
        ),
        origin,
      );
    }

    const collisionError = await checkExtPubkeyCollision(user, extPubkey);
    if (collisionError) {
      return withFirstPartyCors(
        NextResponse.json({ error: collisionError }, { status: 409 }),
        origin,
      );
    }

    const code = randomBytes(32).toString("hex");
    const codeHash = createHash("sha256").update(code, "utf8").digest("hex");
    const expiresAt = new Date(Date.now() + AUTH_CODE_TTL_MS);

    await prisma.extensionAuthCode.create({
      data: {
        codeHash,
        userId: user.id,
        extPubkey,
        state,
        expiresAt,
      },
    });

    return withFirstPartyCors(
      NextResponse.json({
        ok: true,
        code,
        expiresAt: expiresAt.toISOString(),
        user: {
          id: user.id,
          username: user.username,
        },
      }),
      origin,
    );
  } catch (err) {
    console.error("[api/v1/extension/session/code] error:", err);
    return withFirstPartyCors(
      NextResponse.json(
        { error: "Could not create extension authorization code." },
        { status: 500 },
      ),
      origin,
    );
  }
}
