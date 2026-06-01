import { NextRequest, NextResponse } from "next/server";
import { getAuthedDbUser } from "@/lib/auth-user";
import { withV1Cors, v1CorsHeaders } from "@/lib/protocol/cors";
import { isValidSolanaPubkey } from "@/lib/protocol/signature";
import {
  confirmCommentTip,
  prepareCommentTipTransaction,
  type TipMint,
} from "@/lib/protocol/tips";

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: v1CorsHeaders(null) });
}

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  const origin = req.headers.get("origin");
  const { id: commentId } = await context.params;
  const body = (await req.json().catch(() => null)) as {
    fromWallet?: string;
    mint?: string;
    amount?: number;
    action?: string;
    txSignature?: string;
  } | null;

  if (!body?.fromWallet || !isValidSolanaPubkey(body.fromWallet)) {
    return withV1Cors(NextResponse.json({ error: "Invalid fromWallet" }, { status: 400 }), origin);
  }

  const mint = (body.mint === "USDC" ? "USDC" : "SOL") as TipMint;

  if (body.action === "confirm") {
    if (!body.txSignature || typeof body.amount !== "number") {
      return withV1Cors(NextResponse.json({ error: "Missing confirm fields" }, { status: 400 }), origin);
    }
    const user = await getAuthedDbUser(req.headers.get("authorization"));
    if (user?.walletAddress && user.walletAddress !== body.fromWallet) {
      return withV1Cors(NextResponse.json({ error: "Unauthorized" }, { status: 401 }), origin);
    }
    try {
      const result = await confirmCommentTip({
        commentId,
        fromWallet: body.fromWallet,
        mint,
        amount: body.amount,
        txSignature: body.txSignature,
        fromUserId: user?.id,
      });
      return withV1Cors(NextResponse.json({ ok: true, tipId: result.id }), origin);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Confirm failed";
      return withV1Cors(NextResponse.json({ error: message }, { status: 400 }), origin);
    }
  }

  if (typeof body.amount !== "number" || body.amount <= 0) {
    return withV1Cors(NextResponse.json({ error: "Invalid amount" }, { status: 400 }), origin);
  }

  try {
    const prepared = await prepareCommentTipTransaction({
      commentId,
      fromWallet: body.fromWallet,
      mint,
      amount: body.amount,
    });
    return withV1Cors(NextResponse.json(prepared), origin);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Prepare failed";
    return withV1Cors(NextResponse.json({ error: message }, { status: 400 }), origin);
  }
}
