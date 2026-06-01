import { NextRequest, NextResponse } from "next/server";
import { withV1Cors, v1CorsHeaders } from "@/lib/protocol/cors";
import { targetHash } from "@/lib/protocol/target";
import { getTargetIntelligence } from "@/lib/protocol/intelligence";

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: v1CorsHeaders(null) });
}

export async function GET(req: NextRequest) {
  const origin = req.headers.get("origin");
  const mint = req.nextUrl.searchParams.get("mint")?.trim();
  const appId = req.nextUrl.searchParams.get("appId")?.trim() ?? "topnews";

  if (!mint) {
    return withV1Cors(NextResponse.json({ error: "mint query required" }, { status: 400 }), origin);
  }

  const hash = targetHash("token_mint", mint);
  const intelligence = await getTargetIntelligence(appId, hash);

  return withV1Cors(
    NextResponse.json({
      mint,
      targetType: "token_mint",
      humanVerifiedComments: intelligence.verifiedHumanCount,
      ...intelligence,
    }),
    origin,
  );
}
