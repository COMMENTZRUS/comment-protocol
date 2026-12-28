import { NextRequest, NextResponse } from "next/server";
import { v1CorsHeaders, v1CorsPreflight, withV1Cors } from "@/lib/protocol/cors";
import { epochDateToYyyymmdd } from "@/lib/protocol/reputation-leaf";
import { getWalletReputationProof } from "@/lib/protocol/reputation-snapshot";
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

  const proof = await getWalletReputationProof(wallet, epochDate);
  if (!proof) {
    return withV1Cors(
      NextResponse.json(
        { error: "Reputation snapshot proof not found for wallet" },
        { status: 404 },
      ),
      origin,
    );
  }

  return withV1Cors(
    NextResponse.json(proof, {
      headers: {
        // C-V4-12: Historical epoch proofs are immutable; latest proof caches safely at the edge
        "Cache-Control": epochDate
          ? "public, max-age=300, s-maxage=3600, stale-while-revalidate=86400"
          : "public, max-age=60, s-maxage=300, stale-while-revalidate=3600",
      },
    }),
    origin,
  );
}
