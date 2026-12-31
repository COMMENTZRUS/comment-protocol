import { Prisma } from "@prisma/client";
import { NextRequest, NextResponse } from "next/server";
import {
  extensionBearerRejectedResponse,
  getAuthedPrivyUser,
  isExtensionBearerRejected,
} from "@/lib/auth-user";
import { invalidateUserBadgeCacheAsync } from "@/lib/badges";
import { verifyPrivyUserOwnsSolanaWallet } from "@/lib/privy";
import {
  firstPartyCorsHeaders,
  firstPartyCorsPreflight,
  withFirstPartyCors,
} from "@/lib/protocol/cors";
import { linkWalletToUser } from "@/lib/protocol/identity";
import { isValidSolanaPubkey } from "@/lib/protocol/signature";
import { prisma } from "@/lib/prisma";
import { HUMANITY_TIER_WORLD_ID } from "@/lib/protocol/humanity";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";

const WORLD_ID_HTTP_TIMEOUT_MS = 10_000;

async function verifyWorldIdProof(input: {
  appId: string;
  action: string;
  proof: string;
  merkleRoot: string;
  nullifierHash: string;
  verificationLevel: "orb";
  signal: string;
}): Promise<boolean> {
  try {
    const res = await fetch(
      `https://developer.worldcoin.org/api/v1/verify/${encodeURIComponent(input.appId)}`,
      {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(WORLD_ID_HTTP_TIMEOUT_MS),
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          nullifier_hash: input.nullifierHash,
          merkle_root: input.merkleRoot,
          proof: input.proof,
          verification_level: input.verificationLevel,
          action: input.action,
          signal: input.signal,
        }),
      },
    );
    if (!res.ok) return false;
    const data = (await res.json()) as { success?: boolean };
    return data.success === true;
  } catch {
    return false;
  }
}

export async function OPTIONS(req: NextRequest) {
  return firstPartyCorsPreflight(req);
}

export async function POST(req: NextRequest) {
  const origin = req.headers.get("origin");
  try {
    const ip = getClientIp(req);
    const rl = await checkRateLimit(`worldid-confirm:${ip}`, 10, 60);
    if (!rl.allowed) {
      return rateLimitResponse(rl.retryAfterSeconds, firstPartyCorsHeaders(origin));
    }

    const appId = process.env.WORLD_ID_APP_ID?.trim();
    const action = process.env.WORLD_ID_ACTION?.trim();
    if (!appId || !action) {
      return withFirstPartyCors(
        NextResponse.json({ error: "World ID verification is not configured" }, { status: 503 }),
        origin,
      );
    }

    const authHeader = req.headers.get("authorization");
    if (isExtensionBearerRejected(authHeader)) {
      return extensionBearerRejectedResponse(firstPartyCorsHeaders(origin));
    }

    const user = await getAuthedPrivyUser(authHeader);
    if (!user) {
      return withFirstPartyCors(NextResponse.json({ error: "Unauthorized" }, { status: 401 }), origin);
    }

    const body = (await req.json().catch(() => null)) as {
      wallet?: string;
      nullifierHash?: string;
      verificationLevel?: string;
      proof?: string;
      merkleRoot?: string;
    } | null;

    const wallet = typeof body?.wallet === "string" ? body.wallet.trim() : "";
    if (!wallet || !isValidSolanaPubkey(wallet)) {
      return withFirstPartyCors(NextResponse.json({ error: "Invalid wallet" }, { status: 400 }), origin);
    }

    const proof = typeof body?.proof === "string" ? body.proof.trim() : "";
    const merkleRoot = typeof body?.merkleRoot === "string" ? body.merkleRoot.trim() : "";
    const nullifierHash = typeof body?.nullifierHash === "string" ? body.nullifierHash.trim() : "";

    if (!proof || !merkleRoot || !nullifierHash || nullifierHash.length < 8) {
      return withFirstPartyCors(
        NextResponse.json({ error: "proof, merkleRoot, and valid nullifierHash are required" }, { status: 400 }),
        origin,
      );
    }

    if (body?.verificationLevel !== "orb") {
      return withFirstPartyCors(
        NextResponse.json({ error: "Only orb verificationLevel is supported" }, { status: 400 }),
        origin,
      );
    }

    // M-V4-16: Prevent overwriting an existing non-null World ID nullifier with a different one.
    if (user.worldIdNullifier && user.worldIdNullifier !== nullifierHash) {
      return withFirstPartyCors(
        NextResponse.json(
          { error: "This account is already verified with a different World ID." },
          { status: 409 },
        ),
        origin,
      );
    }

    if (user.walletAddress && user.walletAddress !== wallet) {
      return withFirstPartyCors(NextResponse.json({ error: "Wallet mismatch" }, { status: 403 }), origin);
    }

    const ownsWallet =
      user.walletAddress === wallet ||
      (await verifyPrivyUserOwnsSolanaWallet(user.privyDid, wallet));
    if (!ownsWallet) {
      return withFirstPartyCors(
        NextResponse.json({ error: "Wallet ownership verification failed" }, { status: 403 }),
        origin,
      );
    }

    const worldIdVerified = await verifyWorldIdProof({
      appId,
      action,
      proof,
      merkleRoot,
      nullifierHash,
      verificationLevel: "orb",
      signal: wallet,
    });

    if (worldIdVerified !== true) {
      return withFirstPartyCors(
        NextResponse.json({ error: "World ID proof verification failed" }, { status: 403 }),
        origin,
      );
    }

    const existing = await prisma.user.findFirst({
      where: { worldIdNullifier: nullifierHash },
      select: { id: true },
    });
    if (existing && existing.id !== user.id) {
      return withFirstPartyCors(
        NextResponse.json({ error: "World ID nullifier already used" }, { status: 409 }),
        origin,
      );
    }

    // M-V4-16: Use canonical `linkWalletToUser` (safely merges force-include placeholders)
    // instead of a raw `walletAddress` write that fails with P2002 for force-include users.
    if (!user.walletAddress) {
      const linked = await linkWalletToUser(user.id, wallet);
      if (!linked) {
        return withFirstPartyCors(
          NextResponse.json(
            { error: "Wallet could not be linked to your account (may belong to another account)" },
            { status: 409 },
          ),
          origin,
        );
      }
    }

    try {
      const updated = await prisma.user.updateMany({
        where: {
          id: user.id,
          OR: [{ worldIdNullifier: null }, { worldIdNullifier: nullifierHash }],
        },
        data: {
          worldIdNullifier: nullifierHash,
          humanityTier: Math.max(user.humanityTier, HUMANITY_TIER_WORLD_ID),
        },
      });
      if (updated.count === 0) {
        return withFirstPartyCors(
          NextResponse.json(
            { error: "This account is already verified with a different World ID." },
            { status: 409 },
          ),
          origin,
        );
      }
      await invalidateUserBadgeCacheAsync(user.id);
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
        return withFirstPartyCors(
          NextResponse.json({ error: "World ID nullifier or wallet already linked" }, { status: 409 }),
          origin,
        );
      }
      throw err;
    }

    return withFirstPartyCors(
      NextResponse.json({
        ok: true,
        humanityTier: HUMANITY_TIER_WORLD_ID,
        verificationLevel: "orb",
        worldIdVerified: true,
      }),
      origin,
    );
  } catch (err) {
    console.error("[api/v1/humanity/worldid/confirm] unexpected error:", err);
    return withFirstPartyCors(
      NextResponse.json({ error: "Could not complete World ID verification" }, { status: 500 }),
      origin,
    );
  }
}
