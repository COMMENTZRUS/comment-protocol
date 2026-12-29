import { NextRequest, NextResponse } from "next/server";
import { applyEdgeCacheHeaders } from "@/lib/api-helpers";
import { v1CorsHeaders, v1CorsPreflight, withV1Cors } from "@/lib/protocol/cors";
import { epochDateToYyyymmdd } from "@/lib/protocol/reputation-leaf";
import {
  getWalletReputationProof,
  SnapshotProofBusyError,
} from "@/lib/protocol/reputation-snapshot";
import { isValidSolanaPubkey } from "@/lib/protocol/signature";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";

export async function OPTIONS(req: NextRequest) {
  return v1CorsPreflight(req);
}

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ wallet: string }> },
) {
  const origin = req.headers.get("origin");
  const rl = await checkRateLimit(
    `v1:reputation:proof:${getClientIp(req)}`,
    60,
    60,
  );
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds, v1CorsHeaders(origin));
  }

  const { wallet: rawWallet } = await context.params;
  const wallet = typeof rawWallet === "string" ? rawWallet.trim() : "";
  if (!wallet || !isValidSolanaPubkey(wallet)) {
    return withV1Cors(
      NextResponse.json({ error: "Invalid Solana wallet address" }, { status: 400 }),
      origin,
    );
  }

  const rawEpoch = req.nextUrl.searchParams.get("epochDate")?.trim();
  let epochDate: string | undefined;
  if (rawEpoch) {
    try {
      epochDateToYyyymmdd(rawEpoch);
      epochDate = rawEpoch;
    } catch {
      return withV1Cors(
        NextResponse.json(
          { error: "Invalid epochDate parameter (expected YYYY-MM-DD)" },
          { status: 400 },
        ),
        origin,
      );
    }
  }

  let proof;
  try {
    proof = await getWalletReputationProof(wallet, epochDate);
  } catch (err) {
    if (err instanceof SnapshotProofBusyError) {
      return withV1Cors(
        NextResponse.json(
          { error: err.message },
          {
            status: 503,
            headers: {
              "Retry-After": String(err.retryAfterSeconds),
              "Cache-Control": "no-store",
            },
          },
        ),
        origin,
      );
    }
    throw err;
  }
  if (!proof) {
    return withV1Cors(
      NextResponse.json(
        { error: "Reputation snapshot proof not found for wallet" },
        { status: 404 },
      ),
      origin,
    );
  }

  // C-V4-12 & H-13: Historical epoch proofs are immutable; latest proof caches safely at the edge.
  // Public unauthenticated responses use ACAO: * and omit Vary: Origin/Authorization.
  return applyEdgeCacheHeaders(
    NextResponse.json(proof),
    req,
    epochDate
      ? "public, max-age=300, s-maxage=3600, stale-while-revalidate=86400"
      : "public, max-age=60, s-maxage=300, stale-while-revalidate=3600",
    { branchesOnAuth: false },
  );
}
