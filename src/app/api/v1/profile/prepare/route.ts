import { NextRequest, NextResponse } from "next/server";
import { getAuthedDbUser } from "@/lib/auth-user";
import { verifyPrivyUserOwnsSolanaWallet } from "@/lib/privy";
import { v1CorsHeaders, v1CorsPreflight, withV1Cors } from "@/lib/protocol/cors";
import { redactRpcError } from "@/lib/protocol/rpc";
import { isValidSolanaPubkey } from "@/lib/protocol/signature";
import {
  confirmProfileCreation,
  isValidSolanaTxSignature,
  prepareCreateProfileTransaction,
  ProfileValidationError,
} from "@/lib/protocol/profile";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";

export async function OPTIONS(req: NextRequest) {
  return v1CorsPreflight(req);
}

export async function POST(req: NextRequest) {
  const origin = req.headers.get("origin");
  try {
    const ip = getClientIp(req);
    const rl = await checkRateLimit(`profile-prepare:${ip}`, 15, 60);
    if (!rl.allowed) {
      return rateLimitResponse(rl.retryAfterSeconds, v1CorsHeaders(origin));
    }

    const user = await getAuthedDbUser(req.headers.get("authorization"));
    if (!user) {
      return withV1Cors(NextResponse.json({ error: "Unauthorized" }, { status: 401 }), origin);
    }

    const body = (await req.json().catch(() => null)) as {
      wallet?: unknown;
      action?: unknown;
      txSignature?: unknown;
      profilePda?: unknown;
      profileCidHash?: unknown;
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
      const txSignature = typeof body.txSignature === "string" ? body.txSignature.trim() : "";
      const profilePda = typeof body.profilePda === "string" ? body.profilePda.trim() : "";
      const profileCidHash =
        typeof body.profileCidHash === "string" ? body.profileCidHash.trim() : undefined;

      if (!txSignature || !profilePda || !isValidSolanaTxSignature(txSignature)) {
        return withV1Cors(
          NextResponse.json({ error: "Missing or invalid confirm fields" }, { status: 400 }),
          origin,
        );
      }

      try {
        const confirmed = await confirmProfileCreation(
          wallet,
          txSignature,
          profilePda,
          profileCidHash,
          user.id,
        );
        return withV1Cors(
          NextResponse.json({
            ok: true,
            profilePda: confirmed.profilePda,
            profileCidHash: confirmed.profileCidHash,
          }),
          origin,
        );
      } catch (err) {
        if (err instanceof ProfileValidationError) {
          return withV1Cors(
            NextResponse.json({ error: err.message }, { status: err.status }),
            origin,
          );
        }
        console.error("[api/v1/profile/prepare] confirm error:", redactRpcError(err));
        return withV1Cors(
          NextResponse.json({ error: "Profile confirmation failed" }, { status: 500 }),
          origin,
        );
      }
    }

    try {
      const prepared = await prepareCreateProfileTransaction(wallet);
      return withV1Cors(NextResponse.json(prepared), origin);
    } catch (err) {
      if (err instanceof ProfileValidationError) {
        return withV1Cors(
          NextResponse.json({ error: err.message }, { status: err.status }),
          origin,
        );
      }
      console.error("[api/v1/profile/prepare] prepare error:", redactRpcError(err));
      return withV1Cors(
        NextResponse.json({ error: "Profile transaction preparation failed" }, { status: 500 }),
        origin,
      );
    }
  } catch (err) {
    console.error("[api/v1/profile/prepare] unexpected error:", redactRpcError(err));
    return withV1Cors(
      NextResponse.json({ error: "Internal server error" }, { status: 500 }),
      origin,
    );
  }
}
