import { createHash } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import {
  extensionBearerRejectedResponse,
  getAuthedDbUser,
  getAuthedPrivyUser,
  isExtensionBearerRejected,
} from "@/lib/auth-user";
import { prisma } from "@/lib/prisma";
import {
  buildExtensionSessionPopMessage,
  EXT_SESSION_POP_WINDOW_MS,
  signExtensionSessionToken,
  WEB_DELEGATED_SESSION_DEFAULT_TTL_SECONDS,
} from "@/lib/extension-session";
import { isValidSolanaPubkey, verifyEd25519Strict } from "@/lib/protocol/signature";
import { syncMissingUserWalletsFromPrivy } from "@/lib/protocol/service";
import { v1CorsHeaders, v1CorsPreflight, withV1Cors } from "@/lib/protocol/cors";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";
import { getRedis } from "@/lib/redis";

export const dynamic = "force-dynamic";

const POP_NONCE_TTL_SECONDS = 10 * 60; // 10 minutes (covers ±5 min PoP window)
const POP_NONCE_TTL_MS = POP_NONCE_TTL_SECONDS * 1000;
const POP_NONCE_MEMORY_MAX = 5_000;

const popNonceMemoryCache = new Map<string, number>();

class PopNonceStoreUnavailableError extends Error {
  constructor(message = "Proof-of-possession replay store temporarily unavailable") {
    super(message);
    this.name = "PopNonceStoreUnavailableError";
  }
}

export async function OPTIONS(req: NextRequest) {
  return v1CorsPreflight(req);
}

async function claimPopNonce(extPubkey: string, nonce: string): Promise<boolean> {
  const digest = createHash("sha256")
    .update(`session:${extPubkey}:${nonce}`, "utf8")
    .digest("hex");
  const redisKey = `ext-session:pop-nonce:${digest}`;
  const mustFailClosed =
    process.env.NODE_ENV === "production" &&
    process.env.REQUIRE_EXT_SESSION_POP === "true";

  const redis = getRedis();
  if (redis) {
    try {
      const res = await redis.set(redisKey, "1", "EX", POP_NONCE_TTL_SECONDS, "NX");
      return res === "OK";
    } catch {
      if (mustFailClosed) {
        // H-5: Fail closed in production when REQUIRE_EXT_SESSION_POP=true so Redis blips
        // cannot open cross-isolate PoP replay windows.
        throw new PopNonceStoreUnavailableError();
      }
      /* fallback to bounded in-memory deduplication outside strict prod mode */
    }
  } else if (mustFailClosed) {
    throw new PopNonceStoreUnavailableError();
  }

  const now = Date.now();
  const existingExp = popNonceMemoryCache.get(digest);
  if (existingExp !== undefined && existingExp > now) {
    return false;
  }

  if (popNonceMemoryCache.size >= POP_NONCE_MEMORY_MAX) {
    for (const [k, exp] of popNonceMemoryCache) {
      if (exp <= now) {
        popNonceMemoryCache.delete(k);
      }
    }
    while (popNonceMemoryCache.size >= POP_NONCE_MEMORY_MAX) {
      const oldestKey = popNonceMemoryCache.keys().next().value;
      if (oldestKey === undefined) break;
      popNonceMemoryCache.delete(oldestKey);
    }
  }

  // L-1: Delete before set for proper LRU refresh.
  popNonceMemoryCache.delete(digest);
  popNonceMemoryCache.set(digest, now + POP_NONCE_TTL_MS);
  return true;
}

export async function DELETE(req: NextRequest) {
  const origin = req.headers.get("origin");
  try {
    const rl = await checkRateLimit(`ext-session-revoke:${getClientIp(req)}`, 20, 60, {
      failClosed: true,
    });
    if (!rl.allowed) {
      return rateLimitResponse(rl.retryAfterSeconds, v1CorsHeaders(origin));
    }

    // Allow revocation via either a Privy JWT (web logout) or the active `ext_v1.` token
    // (extension logout) so all delegated sessions for the account are invalidated immediately.
    const user = await getAuthedDbUser(req.headers.get("authorization"));
    if (!user) {
      return withV1Cors(
        NextResponse.json({ error: "Unauthorized" }, { status: 401 }),
        origin,
      );
    }

    const updated = await prisma.user.update({
      where: { id: user.id },
      data: { extSessionVersion: { increment: 1 } },
      select: { extSessionVersion: true },
    });

    await prisma.extensionAuthCode
      .deleteMany({ where: { userId: user.id, usedAt: null } })
      .catch(() => undefined);

    return withV1Cors(
      NextResponse.json({
        ok: true,
        revoked: true,
        extSessionVersion: updated.extSessionVersion,
      }),
      origin,
    );
  } catch (err) {
    console.error("[api/v1/extension/session] revoke error:", err);
    return withV1Cors(
      NextResponse.json(
        { error: "Could not revoke extension sessions." },
        { status: 500 },
      ),
      origin,
    );
  }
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
  const rl = await checkRateLimit(`ext-session:${getClientIp(req)}`, 20, 60, {
    failClosed: true,
  });
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds, v1CorsHeaders(origin));
  }

  const authHeader = req.headers.get("authorization");
  if (isExtensionBearerRejected(authHeader)) {
    return extensionBearerRejectedResponse(v1CorsHeaders(origin));
  }

  const user = await getAuthedPrivyUser(authHeader);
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

  // C-7 / M-V4-11: Strictly reject any extPubkey already owned by another user or used by
  // another user's (or unowned) comments, votes, staked claims, or community notes.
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
      return withV1Cors(
        NextResponse.json(
          { error: "This public key is already associated with another author's comments." },
          { status: 409 }
        ),
        origin
      );
    }
    if (conflictingVote) {
      return withV1Cors(
        NextResponse.json(
          { error: "This public key is already associated with another user's votes." },
          { status: 409 }
        ),
        origin
      );
    }
    if (conflictingStake) {
      return withV1Cors(
        NextResponse.json(
          { error: "This public key is already associated with another user's staked claims." },
          { status: 409 }
        ),
        origin
      );
    }
    if (conflictingNote) {
      return withV1Cors(
        NextResponse.json(
          { error: "This public key is already associated with another user's community notes." },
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

  // C-7 / M-V4-11: Verify Ed25519 proof-of-possession signature over a fresh timestamped challenge
  // bound to this user + extPubkey whenever supplied, deduplicate (extPubkey, popNonce) for 10 min,
  // and require PoP unconditionally when REQUIRE_EXT_SESSION_POP=true.
  const requirePop = process.env.REQUIRE_EXT_SESSION_POP === "true";
  const pop = extractPopFields(bodyObj);
  if (requirePop || pop.provided) {
    const { signature, timestamp, nonce, subject } = pop.fields;
    if (
      !signature ||
      !timestamp ||
      /[\r\n\0]/.test(timestamp) ||
      !nonce ||
      nonce.length < 8 ||
      nonce.length > 128 ||
      /[\r\n\0]/.test(nonce)
    ) {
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
    let nonceClaimed: boolean;
    try {
      nonceClaimed = await claimPopNonce(extPubkey, nonce);
    } catch (err) {
      if (err instanceof PopNonceStoreUnavailableError) {
        return withV1Cors(
          NextResponse.json(
            { error: "Proof-of-possession replay store temporarily unavailable." },
            { status: 503 },
          ),
          origin,
        );
      }
      throw err;
    }
    if (!nonceClaimed) {
      return withV1Cors(
        NextResponse.json(
          { error: "Proof-of-possession nonce has already been used." },
          { status: 409 }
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

    const isWebSession = bodyObj.sessionKind === "web";
    const { token, expiresAt } = signExtensionSessionToken({
      userId: user.id,
      privyDid: user.privyDid,
      extPubkey,
      ver: user.extSessionVersion ?? 0,
      scope: "protocol",
      sessionKind: isWebSession ? "web" : "extension",
      ...(isWebSession ? { ttlSeconds: WEB_DELEGATED_SESSION_DEFAULT_TTL_SECONDS } : {}),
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
