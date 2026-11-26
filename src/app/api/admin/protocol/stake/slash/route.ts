import { Prisma } from "@prisma/client";
import { NextRequest, NextResponse } from "next/server";
import { requireProtocolAdmin } from "@/lib/protocol/admin-auth";
import { slashStakedClaim } from "@/lib/protocol/staked-claims";

/** LATENT — admin slash a reputation-backed stake (same-origin only, no mod UI). */
export async function POST(req: NextRequest) {
  const admin = await requireProtocolAdmin(req.headers.get("authorization"));
  if (!admin) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const body = (await req.json().catch(() => null)) as { claimId?: string } | null;
  if (!body?.claimId?.trim()) {
    return NextResponse.json({ error: "claimId required" }, { status: 400 });
  }

  try {
    const claim = await slashStakedClaim(body.claimId.trim());
    return NextResponse.json({ claim, latent: true });
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2025") {
      return NextResponse.json({ error: "Stake not found" }, { status: 404 });
    }
    const msg = e instanceof Error ? e.message : "Slash failed";
    return NextResponse.json({ error: msg }, { status: 400 });
  }
}
