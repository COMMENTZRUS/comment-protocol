import { NextRequest, NextResponse } from "next/server";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";
import { v1CorsHeaders, v1CorsPreflight, withV1Cors } from "@/lib/protocol/cors";
import {
  isRisc0ProverConfigured,
  verifyDailyTallyProofViaRailway,
} from "@/lib/protocol/risc0-prover";

export const dynamic = "force-dynamic";

export async function OPTIONS(req: NextRequest) {
  return v1CorsPreflight(req);
}

/**
 * POST /api/v1/pools/verify-proof
 * Cryptographically verifies a RISC Zero tally proof receipt (`seal`, optional `journalHex` / `imageId`)
 * via the self-hosted Railway `comment-protocol-risc0-prover` service.
 */
export async function POST(req: NextRequest) {
  const origin = req.headers.get("origin");
  const rl = await checkRateLimit(`v1:pools:verify-proof:${getClientIp(req)}`, 30, 60);
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds, v1CorsHeaders(origin));
  }

  if (!isRisc0ProverConfigured()) {
    return withV1Cors(
      NextResponse.json(
        {
          verified: false,
          reason: "risc0_prover_not_configured",
          message:
            "Set RISC0_PROVER_URL (e.g. your self-hosted Railway comment-protocol-risc0-prover service) to enable live RISC Zero receipt verification.",
        },
        { status: 503 },
      ),
      origin,
    );
  }

  let body: {
    seal?: unknown;
    journalHex?: unknown;
    imageId?: unknown;
  };
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return withV1Cors(NextResponse.json({ error: "Invalid JSON body." }, { status: 400 }), origin);
  }

  const seal = typeof body.seal === "string" ? body.seal.trim() : "";
  const journalHex =
    typeof body.journalHex === "string" && body.journalHex.trim()
      ? body.journalHex.trim()
      : undefined;
  const imageId =
    typeof body.imageId === "string" && body.imageId.trim() ? body.imageId.trim() : undefined;

  if (!seal || seal.length > 22_000_000) {
    return withV1Cors(
      NextResponse.json({ verified: false, reason: "missing_or_oversized_seal" }, { status: 400 }),
      origin,
    );
  }

  const result = await verifyDailyTallyProofViaRailway({ seal, journalHex, imageId });
  return withV1Cors(NextResponse.json(result, { status: result.verified ? 200 : 422 }), origin);
}
