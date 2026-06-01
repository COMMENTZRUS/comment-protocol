import { NextRequest, NextResponse } from "next/server";
import { withV1Cors, v1CorsHeaders } from "@/lib/protocol/cors";
import { getThreadGate } from "@/lib/protocol/thread-gate";

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: v1CorsHeaders(null) });
}

export async function GET(req: NextRequest) {
  const origin = req.headers.get("origin");
  const appId = req.nextUrl.searchParams.get("appId")?.trim() ?? "topnews";
  const targetHash = req.nextUrl.searchParams.get("targetHash")?.trim();

  if (!targetHash || !/^[a-f0-9]{64}$/.test(targetHash)) {
    return withV1Cors(NextResponse.json({ error: "Invalid targetHash" }, { status: 400 }), origin);
  }

  const gate = await getThreadGate(appId, targetHash);
  return withV1Cors(
    NextResponse.json({
      appId,
      targetHash,
      gate: gate
        ? {
            minHumanityTier: gate.minHumanityTier,
            minReputation: gate.minReputation,
            requiredTokenMint: gate.requiredTokenMint,
            minTokenBalance: gate.minTokenBalance?.toString() ?? null,
            enabled: gate.enabled,
          }
        : null,
    }),
    origin,
  );
}
