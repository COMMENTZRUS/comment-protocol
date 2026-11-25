import { NextRequest, NextResponse } from "next/server";
import { getAuthedDbUser } from "@/lib/auth-user";
import { verifyPrivyUserOwnsSolanaWallet } from "@/lib/privy";
import { withV1Cors, v1CorsHeaders } from "@/lib/protocol/cors";
import { isValidSolanaPubkey } from "@/lib/protocol/signature";
import {
  confirmProfileCreation,
  prepareCreateProfileTransaction,
} from "@/lib/protocol/profile";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";

export async function OPTIONS(req: NextRequest) {
  return new NextResponse(null, { status: 204, headers: v1CorsHeaders(req.headers.get("origin")) });
}

export async function POST(req: NextRequest) {
  const origin = req.headers.get("origin");
  const ip = getClientIp(req);
  const rl = await checkRateLimit(`profile-prepare:${ip}`, 15, 60);
  if (!rl.allowed) {
    return withV1Cors(rateLimitResponse(rl.retryAfterSeconds), origin);
  }

  const user = await getAuthedDbUser(req.headers.get("authorization"));
  if (!user) {
    return withV1Cors(NextResponse.json({ error: "Unauthorized" }, { status: 401 }), origin);
  }

  const body = (await req.json().catch(() => null)) as {
    wallet?: string;
    action?: string;
    txSignature?: string;
    profilePda?: string;
    profileCidHash?: string;
  } | null;

  const wallet = typeof body?.wallet === "string" ? body.wallet.trim() : "";
  if (!wallet || !isValidSolanaPubkey(wallet)) {
    return withV1Cors(NextResponse.json({ error: "Invalid wallet" }, { status: 400 }), origin);
  }

  if (user.walletAddress && user.walletAddress !== wallet) {
    return withV1Cors(NextResponse.json({ error: "Wallet mismatch" }, { status: 403 }), origin);
  }

  const ownsWallet =
    user.walletAddress === wallet ||
    (await verifyPrivyUserOwnsSolanaWallet(user.privyDid, wallet));
  if (!ownsWallet) {
    return withV1Cors(NextResponse.json({ error: "Forbidden" }, { status: 403 }), origin);
  }

  if (body?.action === "confirm") {
    if (!body.txSignature || !body.profilePda || !body.profileCidHash) {
      return withV1Cors(NextResponse.json({ error: "Missing confirm fields" }, { status: 400 }), origin);
    }
    try {
      await confirmProfileCreation(
        wallet,
        body.txSignature,
        body.profilePda,
        body.profileCidHash,
        user.id,
      );
      return withV1Cors(NextResponse.json({ ok: true }), origin);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Confirm failed";
      return withV1Cors(NextResponse.json({ error: message }, { status: 400 }), origin);
    }
  }

  try {
    const prepared = await prepareCreateProfileTransaction(wallet);
    return withV1Cors(NextResponse.json(prepared), origin);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Prepare failed";
    return withV1Cors(NextResponse.json({ error: message }, { status: 400 }), origin);
  }
}
