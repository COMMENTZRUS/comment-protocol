import { NextRequest, NextResponse } from "next/server";
import { getAuthedDbUser } from "@/lib/auth-user";
import { withV1Cors, v1CorsHeaders } from "@/lib/protocol/cors";
import { isValidSolanaPubkey } from "@/lib/protocol/signature";
import {
  confirmProfileCreation,
  prepareCreateProfileTransaction,
} from "@/lib/protocol/profile";

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: v1CorsHeaders(null) });
}

export async function POST(req: NextRequest) {
  const origin = req.headers.get("origin");
  const body = (await req.json().catch(() => null)) as {
    wallet?: string;
    action?: string;
    txSignature?: string;
    profilePda?: string;
    profileCidHash?: string;
  } | null;

  if (!body?.wallet || !isValidSolanaPubkey(body.wallet)) {
    return withV1Cors(NextResponse.json({ error: "Invalid wallet" }, { status: 400 }), origin);
  }

  if (body.action === "confirm") {
    const user = await getAuthedDbUser(req.headers.get("authorization"));
    if (!user?.walletAddress || user.walletAddress !== body.wallet) {
      return withV1Cors(NextResponse.json({ error: "Unauthorized" }, { status: 401 }), origin);
    }
    if (!body.txSignature || !body.profilePda || !body.profileCidHash) {
      return withV1Cors(NextResponse.json({ error: "Missing confirm fields" }, { status: 400 }), origin);
    }
    try {
      await confirmProfileCreation(body.wallet, body.txSignature, body.profilePda, body.profileCidHash);
      return withV1Cors(NextResponse.json({ ok: true }), origin);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Confirm failed";
      return withV1Cors(NextResponse.json({ error: message }, { status: 400 }), origin);
    }
  }

  try {
    const prepared = await prepareCreateProfileTransaction(body.wallet);
    return withV1Cors(NextResponse.json(prepared), origin);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Prepare failed";
    return withV1Cors(NextResponse.json({ error: message }, { status: 400 }), origin);
  }
}
