import { NextRequest, NextResponse } from "next/server";
import { getAuthedDbUser } from "@/lib/auth-user";
import { prisma } from "@/lib/prisma";
import {
  buildExtensionSessionPopMessage,
  EXT_SESSION_POP_WINDOW_MS,
  isExtensionSessionBearer,
  signExtensionSessionToken,
} from "@/lib/extension-session";
import { isValidSolanaPubkey, verifyEd25519Strict } from "@/lib/protocol/signature";
import { syncMissingUserWalletsFromPrivy } from "@/lib/protocol/service";
import { v1CorsHeaders, v1CorsPreflight, withV1Cors } from "@/lib/protocol/cors";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";

export async function OPTIONS(req: NextRequest) {
  return v1CorsPreflight(req);
}

type PopFields = {
  signature: string;
  timestamp: string;
  nonce: string;
  subject?: string;
};

function extractPopFields(body: Record<string, unknown>): {
  provided: boolean;
  fields: Partial<PopFields>;
} {
  const nested =
    typeof body.proofOfPossession === "object" && body.proofOfPossession !== null
      ? (body.proofOfPossession as Record<string, unknown>)
      : null;

  const rawSig = nested?.signature ?? body.popSignature;
  const rawTs = nested?.timestamp ?? body.popTimestamp;
  const rawNonce = nested?.nonce ?? body.popNonce;
  const rawSub = nested?.subject ?? body.popSubject;

  const provided =
    nested !== null ||
    rawSig !== undefined ||
    rawTs !== undefined ||
    rawNonce !== undefined ||
    rawSub !== undefined;

  return {
    provided,
    fields: {
      signature: typeof rawSig === "string" ? rawSig.trim() : undefined,
      timestamp:
        typeof rawTs === "string"
          ? rawTs.trim()
          : typeof rawTs === "number" && Number.isFinite(rawTs)
            ? String(rawTs)
            : undefined,
      nonce: typeof rawNonce === "string" ? rawNonce.trim() : undefined,
      subject: typeof rawSub === "string" ? rawSub.trim() : undefined,
    },
  };
}

function parsePopTimestampMs(raw: string): number {
  if (/^\d+$/.test(raw)) {
    const n = Number(raw);
    return Number.isFinite(n) ? n : NaN;
  }
  return Date.parse(raw);
}

export async function POST(req: NextRequest) {
  const origin = req.headers.get("origin");
  const rl = await checkRateLimit(`ext-session:${getClientIp(req)}`, 20, 60);
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds, v1CorsHeaders(origin));
  }

  const authHeader = req.headers.get("authorization");
  if (isExtensionSessionBearer(authHeader)) {
    return withV1Cors(
      NextResponse.json(
        { error: "Must authenticate with Privy to mint an extension session." },
        { status: 401 }
      ),
      origin
    );
  }

  const user = await getAuthedDbUser(authHeader);
  if (!user) {
    return withV1Cors(
      NextResponse.json({ error: "Unauthorized" }, { status: 401 }),
      origin
    );
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return withV1Cors(
      NextResponse.json({ error: "Invalid JSON" }, { status: 400 }),
      origin
    );
  }

  const bodyObj =
    typeof body === "object" && body !== null
      ? (body as Record<string, unknown>)
      : {};

  const extPubkey =
    typeof bodyObj.extPubkey === "string" ? bodyObj.extPubkey.trim() : "";

  if (!isValidSolanaPubkey(extPubkey)) {
    return withV1Cors(
      NextResponse.json(
        { error: "Valid Ed25519 public key (extPubkey) is required." },
        { status: 400 }
      ),
      origin
    );
  }

  // C-7: Strictly reject any extPubkey already owned by another user or used by another
  // user's (or unowned force-included) prior comment so an attacker can never bind a victim's key.
  try {
    const existingWalletOwner = await prisma.user.findUnique({
      where: { walletAddress: extPubkey },
      select: { id: true },
    });
    if (existingWalletOwner && existingWalletOwner.id !== user.id) {
      return withV1Cors(
        NextResponse.json(
          { error: "This public key is already linked to another account." },
          { status: 409 }
        ),
        origin
      );
    }

    const conflictingComment = await prisma.protocolComment.findFirst({
      where: {
        authorWallet: extPubkey,
        ...(user.walletAddress === extPubkey
          ? { userId: { not: null }, NOT: { userId: user.id } }
          : { OR: [{ userId: null }, { userId: { not: user.id } }] }),
      },
      select: { id: true },
    });
    if (conflictingComment) {
      return withV1Cors(
        NextResponse.json(
          { error: "This public key is already associated with another author's comments." },
          { status: 409 }
        ),
        origin
      );
    }
  } catch (err) {
    console.error("[api/v1/extension/session] key ownership check failed:", err);
    return withV1Cors(
      NextResponse.json(
        { error: "Could not verify public key ownership." },
        { status: 500 }
      ),
      origin
    );
  }

  // C-7: Verify Ed25519 proof-of-possession signature over a fresh timestamped challenge bound
  // to this user + extPubkey whenever supplied, and require it unconditionally when
  // REQUIRE_EXT_SESSION_POP=true (keeps @commentzrus/protocol-sdk@2.0.4 compatible until v2.0.5).
  const requirePop = process.env.REQUIRE_EXT_SESSION_POP === "true";
  const pop = extractPopFields(bodyObj);
  if (requirePop || pop.provided) {
    const { signature, timestamp, nonce, subject } = pop.fields;
    if (!signature || !timestamp || !nonce || nonce.length < 8 || nonce.length > 128) {
      return withV1Cors(
        NextResponse.json(
          { error: "Proof-of-possession requires popSignature, popTimestamp, and popNonce." },
          { status: 400 }
        ),
        origin
      );
    }
    const tsMs = parsePopTimestampMs(timestamp);
    if (!Number.isFinite(tsMs) || Math.abs(Date.now() - tsMs) > EXT_SESSION_POP_WINDOW_MS) {
      return withV1Cors(
        NextResponse.json(
          { error: "Proof-of-possession timestamp is outside the allowed window." },
          { status: 400 }
        ),
        origin
      );
    }
    const allowedSubjects = [user.id, user.privyDid].filter(Boolean);
    if (subject && !allowedSubjects.includes(subject)) {
      return withV1Cors(
        NextResponse.json(
          { error: "Proof-of-possession subject does not match authenticated user." },
          { status: 401 }
        ),
        origin
      );
    }
    const subjectsToTry = subject ? [subject] : allowedSubjects;
    const verifiedPop = subjectsToTry.some((sub) =>
      verifyEd25519Strict(
        buildExtensionSessionPopMessage({
          extPubkey,
          subject: sub,
          timestamp,
          nonce,
        }),
        signature,
        extPubkey
      )
    );
    if (!verifiedPop) {
      return withV1Cors(
        NextResponse.json(
          { error: "Invalid Ed25519 proof-of-possession signature for extPubkey." },
          { status: 401 }
        ),
        origin
      );
    }
  }

  try {
    // H-11: Sync missing Privy-linked canonical owner wallets on authenticated session creation
    // instead of triggering write-on-read Privy lookups on public GET endpoints.
    let syncedSol = user.walletAddress;
    let syncedEth = user.ethWalletAddress;
    if (!syncedSol || !syncedEth) {
      const synced = await syncMissingUserWalletsFromPrivy(
        user.id,
        user.privyDid,
        syncedSol,
        syncedEth,
      ).catch(() => ({ walletAddress: syncedSol, ethWalletAddress: syncedEth }));
      syncedSol = synced.walletAddress;
      syncedEth = synced.ethWalletAddress;
    }

    const { token, expiresAt } = signExtensionSessionToken({
      userId: user.id,
      privyDid: user.privyDid,
      extPubkey,
    });
    return withV1Cors(
      NextResponse.json({
        sessionToken: token,
        expiresAt,
        user: {
          id: user.id,
          username: user.username,
          walletAddress: syncedSol,
          ethWalletAddress: syncedEth,
          karma: user.karma,
        },
      }),
      origin
    );
  } catch (err) {
    console.error("[api/v1/extension/session] mint error:", err);
    return withV1Cors(
      NextResponse.json(
        { error: "Could not initialize extension session." },
        { status: 500 }
      ),
      origin
    );
  }
}
