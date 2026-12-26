import { NextRequest, NextResponse } from "next/server";
import { getAuthedDbUser } from "@/lib/auth-user";
import { v1CorsHeaders, v1CorsPreflight, withV1Cors } from "@/lib/protocol/cors";
import { epochDateToYyyymmdd } from "@/lib/protocol/reputation-leaf";
import { prepareSyncUserProfileFromSnapshotTx } from "@/lib/protocol/reputation-snapshot";
import {
  PayloadTooLargeError,
  readRequestTextWithLimit,
} from "@/lib/protocol/request-body";
import { isValidSolanaPubkey } from "@/lib/protocol/signature";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";

const MAX_SYNC_PDA_BODY_BYTES = 8 * 1024;

export async function OPTIONS(req: NextRequest) {
  return v1CorsPreflight(req);
}

export async function POST(req: NextRequest) {
  const origin = req.headers.get("origin");
  const rl = await checkRateLimit(
    `v1:reputation:sync-pda:${getClientIp(req)}`,
    20,
    60,
  );
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds, v1CorsHeaders(origin));
  }

  let body: {
    wallet?: unknown;
    epochDate?: unknown;
    feePayer?: unknown;
  } = {};
  try {
    const raw = await readRequestTextWithLimit(req, MAX_SYNC_PDA_BODY_BYTES);
    if (raw.trim().length > 0) {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        body = parsed as typeof body;
      }
    }
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      return withV1Cors(
        NextResponse.json({ error: err.message }, { status: 413 }),
        origin,
      );
    }
    return withV1Cors(
      NextResponse.json({ error: "Invalid JSON request body" }, { status: 400 }),
      origin,
    );
  }

  const authHeader = req.headers.get("authorization");
  const authedUser = authHeader ? await getAuthedDbUser(authHeader) : null;

  const bodyWallet = typeof body.wallet === "string" ? body.wallet.trim() : "";
  const wallet = bodyWallet || authedUser?.walletAddress?.trim() || "";
  if (!wallet || !isValidSolanaPubkey(wallet)) {
    return withV1Cors(
      NextResponse.json(
        { error: "A valid Solana wallet address (or authenticated user with linked Solana wallet) is required" },
        { status: 400 },
      ),
      origin,
    );
  }

  let epochDate: string | undefined;
  if (typeof body.epochDate === "string" && body.epochDate.trim()) {
    const candidate = body.epochDate.trim();
    try {
      epochDateToYyyymmdd(candidate);
      epochDate = candidate;
    } catch {
      return withV1Cors(
        NextResponse.json(
          { error: "Invalid epochDate (expected YYYY-MM-DD)" },
          { status: 400 },
        ),
        origin,
      );
    }
  }

  let feePayer: string | undefined;
  if (typeof body.feePayer === "string" && body.feePayer.trim()) {
    const candidate = body.feePayer.trim();
    if (!isValidSolanaPubkey(candidate)) {
      return withV1Cors(
        NextResponse.json(
          { error: "Invalid feePayer Solana wallet address" },
          { status: 400 },
        ),
        origin,
      );
    }
    feePayer = candidate;
  }

  try {
    const prepared = await prepareSyncUserProfileFromSnapshotTx(
      wallet,
      epochDate,
      feePayer,
    );
    return withV1Cors(NextResponse.json(prepared), origin);
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "Failed to prepare sync-pda transaction";
    const status = message.includes("not configured")
      ? 503
      : message.includes("not found") || message.includes("No reputation snapshot proof")
        ? 404
        : 400;
    return withV1Cors(NextResponse.json({ error: message }, { status }), origin);
  }
}
