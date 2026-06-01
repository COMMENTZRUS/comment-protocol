import { NextRequest, NextResponse } from "next/server";
import { withV1Cors, v1CorsHeaders } from "@/lib/protocol/cors";
import { isValidSolanaPubkey } from "@/lib/protocol/signature";
import { getProfileStatus } from "@/lib/protocol/profile";

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: v1CorsHeaders(null) });
}

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ wallet: string }> },
) {
  const origin = req.headers.get("origin");
  const { wallet } = await context.params;

  if (!isValidSolanaPubkey(wallet)) {
    return withV1Cors(NextResponse.json({ error: "Invalid wallet" }, { status: 400 }), origin);
  }

  const status = await getProfileStatus(wallet);
  return withV1Cors(NextResponse.json(status), origin);
}
