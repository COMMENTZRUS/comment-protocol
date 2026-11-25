import { NextRequest, NextResponse } from "next/server";
import { withV1Cors, v1CorsHeaders } from "@/lib/protocol/cors";
import { getReputationPassport } from "@/lib/protocol/reputation";

export async function OPTIONS(req: NextRequest) {
  return new NextResponse(null, {
    status: 204,
    headers: v1CorsHeaders(req.headers.get("origin")),
  });
}

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ wallet: string }> },
) {
  const origin = req.headers.get("origin");
  const { wallet } = await context.params;

  if (!wallet || wallet.length < 32) {
    return withV1Cors(NextResponse.json({ error: "Invalid wallet" }, { status: 400 }), origin);
  }

  const passport = await getReputationPassport(wallet);
  if (!passport) {
    return withV1Cors(NextResponse.json({ error: "Not found" }, { status: 404 }), origin);
  }

  return withV1Cors(NextResponse.json({ ...passport, latent: false }), origin);
}
