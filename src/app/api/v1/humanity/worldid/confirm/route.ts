import { NextRequest, NextResponse } from "next/server";
import { getAuthedDbUser } from "@/lib/auth-user";
import { withV1Cors, v1CorsHeaders } from "@/lib/protocol/cors";
import { isValidSolanaPubkey } from "@/lib/protocol/signature";
import { prisma } from "@/lib/prisma";
import { HUMANITY_TIER_WORLD_ID } from "@/lib/protocol/humanity";

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: v1CorsHeaders(null) });
}

export async function POST(req: NextRequest) {
  const origin = req.headers.get("origin");
  const user = await getAuthedDbUser(req.headers.get("authorization"));
  if (!user) {
    return withV1Cors(NextResponse.json({ error: "Unauthorized" }, { status: 401 }), origin);
  }

  const body = (await req.json().catch(() => null)) as {
    wallet?: string;
    nullifierHash?: string;
    verificationLevel?: string;
  } | null;

  if (!body?.wallet || !isValidSolanaPubkey(body.wallet)) {
    return withV1Cors(NextResponse.json({ error: "Invalid wallet" }, { status: 400 }), origin);
  }
  if (!body.nullifierHash || body.nullifierHash.length < 8) {
    return withV1Cors(NextResponse.json({ error: "Invalid nullifierHash" }, { status: 400 }), origin);
  }
  if (user.walletAddress && user.walletAddress !== body.wallet) {
    return withV1Cors(NextResponse.json({ error: "Wallet mismatch" }, { status: 401 }), origin);
  }

  const existing = await prisma.user.findFirst({
    where: { worldIdNullifier: body.nullifierHash },
    select: { id: true },
  });
  if (existing && existing.id !== user.id) {
    return withV1Cors(
      NextResponse.json({ error: "World ID nullifier already used" }, { status: 409 }),
      origin,
    );
  }

  await prisma.user.update({
    where: { id: user.id },
    data: {
      walletAddress: user.walletAddress ?? body.wallet,
      worldIdNullifier: body.nullifierHash,
      humanityTier: Math.max(user.humanityTier, HUMANITY_TIER_WORLD_ID),
    },
  });

  return withV1Cors(
    NextResponse.json({
      ok: true,
      humanityTier: HUMANITY_TIER_WORLD_ID,
      verificationLevel: body.verificationLevel ?? "orb",
    }),
    origin,
  );
}
