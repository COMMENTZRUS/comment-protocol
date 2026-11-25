import { Prisma } from "@prisma/client";
import { NextRequest, NextResponse } from "next/server";
import { withV1Cors, v1CorsHeaders } from "@/lib/protocol/cors";
import { requireProtocolAdmin } from "@/lib/protocol/admin-auth";
import { slashStakedClaim } from "@/lib/protocol/staked-claims";

export async function OPTIONS(req: NextRequest) {
  return new NextResponse(null, { status: 204, headers: v1CorsHeaders(req.headers.get("origin")) });
}

/** LATENT — admin slash a reputation-backed stake (no mod UI). */
export async function POST(req: NextRequest) {
  const origin = req.headers.get("origin");
  const admin = await requireProtocolAdmin(req.headers.get("authorization"));
  if (!admin) {
    return withV1Cors(NextResponse.json({ error: "Forbidden" }, { status: 403 }), origin);
  }

  const body = (await req.json().catch(() => null)) as { claimId?: string } | null;
  if (!body?.claimId?.trim()) {
    return withV1Cors(NextResponse.json({ error: "claimId required" }, { status: 400 }), origin);
  }

  try {
    const claim = await slashStakedClaim(body.claimId.trim());
    return withV1Cors(NextResponse.json({ claim, latent: true }), origin);
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2025") {
      return withV1Cors(NextResponse.json({ error: "Stake not found" }, { status: 404 }), origin);
    }
    const msg = e instanceof Error ? e.message : "Slash failed";
    return withV1Cors(NextResponse.json({ error: msg }, { status: 400 }), origin);
  }
}
