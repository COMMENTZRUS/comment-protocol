import { NextRequest, NextResponse } from "next/server";
import { getAuthedDbUser } from "@/lib/auth-user";
import {
  isExtensionSessionBearer,
  signExtensionSessionToken,
} from "@/lib/extension-session";
import { isValidSolanaPubkey } from "@/lib/protocol/signature";
import { v1CorsHeaders, withV1Cors } from "@/lib/protocol/cors";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";

export async function OPTIONS(req: NextRequest) {
  return new NextResponse(null, {
    status: 204,
    headers: v1CorsHeaders(req.headers.get("origin")),
  });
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

  const extPubkey =
    typeof body === "object" &&
    body !== null &&
    typeof (body as { extPubkey?: unknown }).extPubkey === "string"
      ? (body as { extPubkey: string }).extPubkey.trim()
      : "";

  if (!isValidSolanaPubkey(extPubkey)) {
    return withV1Cors(
      NextResponse.json(
        { error: "Valid Ed25519 public key (extPubkey) is required." },
        { status: 400 }
      ),
      origin
    );
  }

  try {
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
          walletAddress: user.walletAddress,
          ethWalletAddress: user.ethWalletAddress,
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
