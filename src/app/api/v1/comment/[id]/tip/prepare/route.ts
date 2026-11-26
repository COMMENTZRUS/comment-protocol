import { NextRequest, NextResponse } from "next/server";
import { getAuthedDbUser } from "@/lib/auth-user";
import { verifyPrivyUserOwnsSolanaWallet } from "@/lib/privy";
import { withV1Cors, v1CorsHeaders } from "@/lib/protocol/cors";
import { isValidSolanaPubkey } from "@/lib/protocol/signature";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";
import {
  confirmCommentTip,
  isValidSolanaSignature,
  prepareCommentTipTransaction,
  TipError,
  type TipMint,
} from "@/lib/protocol/tips";

export async function OPTIONS(req: NextRequest) {
  return new NextResponse(null, {
    status: 204,
    headers: v1CorsHeaders(req.headers.get("origin"), "POST, OPTIONS"),
  });
}

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  const origin = req.headers.get("origin");
  const ipRl = await checkRateLimit(`v1:tip:prepare:ip:${getClientIp(req)}`, 20, 60);
  if (!ipRl.allowed) {
    return withV1Cors(rateLimitResponse(ipRl.retryAfterSeconds), origin, "POST, OPTIONS");
  }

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
    const user = await getAuthedDbUser(req.headers.get("authorization"));
    if (!user) {
      return withV1Cors(NextResponse.json({ error: "Unauthorized" }, { status: 401 }), origin);
    }

    const userRl = await checkRateLimit(`v1:tip:confirm:user:${user.id}`, 20, 60);
    if (!userRl.allowed) {
      return withV1Cors(rateLimitResponse(userRl.retryAfterSeconds), origin, "POST, OPTIONS");
    }

    const ownsWallet =
      user.walletAddress === body.fromWallet ||
      (await verifyPrivyUserOwnsSolanaWallet(user.privyDid, body.fromWallet));
    if (!ownsWallet) {
      return withV1Cors(NextResponse.json({ error: "Forbidden" }, { status: 403 }), origin);
    }

    if (
      typeof body.txSignature !== "string" ||
      !isValidSolanaSignature(body.txSignature) ||
      typeof body.amount !== "number" ||
      !Number.isFinite(body.amount) ||
      body.amount <= 0
    ) {
      return withV1Cors(
        NextResponse.json({ error: "Invalid confirm fields" }, { status: 400 }),
        origin,
      );
    }

    try {
      const result = await confirmCommentTip({
        commentId,
        fromWallet: body.fromWallet,
        mint,
        amount: body.amount,
        txSignature: body.txSignature,
        fromUserId: user.id,
      });
      return withV1Cors(NextResponse.json({ ok: true, tipId: result.id }), origin);
    } catch (err) {
      if (err instanceof TipError) {
        return withV1Cors(
          NextResponse.json({ error: err.message }, { status: err.status }),
          origin,
        );
      }
      return withV1Cors(NextResponse.json({ error: "Confirm failed" }, { status: 500 }), origin);
    }
  }

  if (typeof body.amount !== "number" || !Number.isFinite(body.amount) || body.amount <= 0) {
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
    if (err instanceof TipError) {
      return withV1Cors(
        NextResponse.json({ error: err.message }, { status: err.status }),
        origin,
      );
    }
    return withV1Cors(NextResponse.json({ error: "Prepare failed" }, { status: 500 }), origin);
  }
}
