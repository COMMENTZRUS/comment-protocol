import { Prisma } from "@prisma/client";
import { NextRequest, NextResponse } from "next/server";
import { getAuthedDbUser } from "@/lib/auth-user";
import { invalidateUserBadgeCache } from "@/lib/badges";
import { verifyPrivyUserOwnsSolanaWallet } from "@/lib/privy";
import { v1CorsPreflight, withV1Cors } from "@/lib/protocol/cors";
import { isValidSolanaPubkey } from "@/lib/protocol/signature";
import { prisma } from "@/lib/prisma";
import { HUMANITY_TIER_WORLD_ID } from "@/lib/protocol/humanity";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";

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
    const res = await fetch(`https://developer.worldcoin.org/api/v1/verify/${encodeURIComponent(input.appId)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        nullifier_hash: input.nullifierHash,
        merkle_root: input.merkleRoot,
        proof: input.proof,
        verification_level: input.verificationLevel,
        action: input.action,
        signal: input.signal,
      }),
    });
    if (!res.ok) return false;
    const data = (await res.json()) as { success?: boolean };
    return data.success === true;
  } catch {
    return false;
  }
}

export async function OPTIONS(req: NextRequest) {
  return v1CorsPreflight(req);
}

export async function POST(req: NextRequest) {
  const origin = req.headers.get("origin");
  const ip = getClientIp(req);
  const rl = await checkRateLimit(`worldid-confirm:${ip}`, 10, 60);
  if (!rl.allowed) {
    return withV1Cors(rateLimitResponse(rl.retryAfterSeconds), origin);
  }

  const appId = process.env.WORLD_ID_APP_ID?.trim();
  const action = process.env.WORLD_ID_ACTION?.trim();
  if (!appId || !action) {
    return withV1Cors(
      NextResponse.json({ error: "World ID verification is not configured" }, { status: 503 }),
      origin,
    );
  }

  const user = await getAuthedDbUser(req.headers.get("authorization"));
  if (!user) {
    return withV1Cors(NextResponse.json({ error: "Unauthorized" }, { status: 401 }), origin);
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
    return withV1Cors(NextResponse.json({ error: "Invalid wallet" }, { status: 400 }), origin);
  }

  const proof = typeof body?.proof === "string" ? body.proof.trim() : "";
  const merkleRoot = typeof body?.merkleRoot === "string" ? body.merkleRoot.trim() : "";
  const nullifierHash = typeof body?.nullifierHash === "string" ? body.nullifierHash.trim() : "";

  if (!proof || !merkleRoot || !nullifierHash || nullifierHash.length < 8) {
    return withV1Cors(
      NextResponse.json({ error: "proof, merkleRoot, and valid nullifierHash are required" }, { status: 400 }),
      origin,
    );
  }

  if (body?.verificationLevel !== "orb") {
    return withV1Cors(
      NextResponse.json({ error: "Only orb verificationLevel is supported" }, { status: 400 }),
      origin,
    );
  }

  if (user.walletAddress && user.walletAddress !== wallet) {
    return withV1Cors(NextResponse.json({ error: "Wallet mismatch" }, { status: 403 }), origin);
  }

  const ownsWallet =
    user.walletAddress === wallet ||
    (await verifyPrivyUserOwnsSolanaWallet(user.privyDid, wallet));
  if (!ownsWallet) {
    return withV1Cors(NextResponse.json({ error: "Wallet ownership verification failed" }, { status: 403 }), origin);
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
    return withV1Cors(NextResponse.json({ error: "World ID proof verification failed" }, { status: 403 }), origin);
  }

  const existing = await prisma.user.findFirst({
    where: { worldIdNullifier: nullifierHash },
    select: { id: true },
  });
  if (existing && existing.id !== user.id) {
    return withV1Cors(
      NextResponse.json({ error: "World ID nullifier already used" }, { status: 409 }),
      origin,
    );
  }

  try {
    await prisma.user.update({
      where: { id: user.id },
      data: {
        walletAddress: user.walletAddress ?? wallet,
        worldIdNullifier: nullifierHash,
        humanityTier: Math.max(user.humanityTier, HUMANITY_TIER_WORLD_ID),
      },
    });
    invalidateUserBadgeCache(user.id);
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      return withV1Cors(
        NextResponse.json({ error: "World ID nullifier or wallet already linked" }, { status: 409 }),
        origin,
      );
    }
    throw err;
  }

  return withV1Cors(
    NextResponse.json({
      ok: true,
      humanityTier: HUMANITY_TIER_WORLD_ID,
      verificationLevel: "orb",
      worldIdVerified: true,
    }),
    origin,
  );
}
