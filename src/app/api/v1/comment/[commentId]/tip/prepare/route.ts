import { NextRequest, NextResponse } from "next/server";
import { getAuthedDbUser } from "@/lib/auth-user";
import { verifyPrivyUserOwnsSolanaWallet } from "@/lib/privy";
import { v1CorsHeaders, v1CorsPreflight, withV1Cors } from "@/lib/protocol/cors";
import { redactRpcError } from "@/lib/protocol/rpc";
import { isValidSolanaPubkey } from "@/lib/protocol/signature";
import {
  confirmCommentTip,
  isValidSolanaSignature,
  prepareCommentTipTransaction,
  TipError,
  type TipMint,
} from "@/lib/protocol/tips";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";

const MAX_TIP_AMOUNT = 1_000_000;

export async function OPTIONS(req: NextRequest) {
  return v1CorsPreflight(req);
}

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ commentId: string }> },
) {
  const origin = req.headers.get("origin");
  try {
    const rl = await checkRateLimit(`v1:comment:tip-prepare:${getClientIp(req)}`, 20, 60);
    if (!rl.allowed) {
      return rateLimitResponse(rl.retryAfterSeconds, v1CorsHeaders(origin));
    }

    const user = await getAuthedDbUser(req.headers.get("authorization"));
    if (!user) {
      return withV1Cors(NextResponse.json({ error: "Unauthorized" }, { status: 401 }), origin);
    }

    const { commentId } = await context.params;
    const body = (await req.json().catch(() => null)) as {
      fromWallet?: unknown;
      mint?: unknown;
      amount?: unknown;
      action?: unknown;
      txSignature?: unknown;
    } | null;

    const fromWallet = typeof body?.fromWallet === "string" ? body.fromWallet.trim() : "";
    if (!fromWallet || !isValidSolanaPubkey(fromWallet)) {
      return withV1Cors(NextResponse.json({ error: "Invalid fromWallet" }, { status: 400 }), origin);
    }

    const ownsWallet =
      user.walletAddress === fromWallet ||
      (await verifyPrivyUserOwnsSolanaWallet(user.privyDid, fromWallet));
    if (!ownsWallet) {
      return withV1Cors(NextResponse.json({ error: "Forbidden" }, { status: 403 }), origin);
    }

    const rawMint = body?.mint === undefined ? "SOL" : body.mint;
    if (rawMint !== "SOL" && rawMint !== "USDC") {
      return withV1Cors(
        NextResponse.json({ error: "mint must be 'SOL' or 'USDC'" }, { status: 400 }),
        origin,
      );
    }
    const mint: TipMint = rawMint;

    if (
      typeof body?.amount !== "number" ||
      !Number.isFinite(body.amount) ||
      body.amount <= 0 ||
      body.amount > MAX_TIP_AMOUNT
    ) {
      return withV1Cors(NextResponse.json({ error: "Invalid amount" }, { status: 400 }), origin);
    }

    if (body.action === "confirm") {
      if (
        typeof body.txSignature !== "string" ||
        !isValidSolanaSignature(body.txSignature.trim())
      ) {
        return withV1Cors(
          NextResponse.json({ error: "Invalid confirm fields" }, { status: 400 }),
          origin,
        );
      }

      try {
        const result = await confirmCommentTip({
          commentId,
          fromWallet,
          mint,
          amount: body.amount,
          txSignature: body.txSignature.trim(),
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
        console.error("[api/v1/comment/tip/prepare] confirm error:", redactRpcError(err));
        return withV1Cors(NextResponse.json({ error: "Confirm failed" }, { status: 500 }), origin);
      }
    }

    try {
      const prepared = await prepareCommentTipTransaction({
        commentId,
        fromWallet,
        mint,
        amount: body.amount,
        fromUserId: user.id,
      });
      return withV1Cors(NextResponse.json(prepared), origin);
    } catch (err) {
      if (err instanceof TipError) {
        return withV1Cors(
          NextResponse.json({ error: err.message }, { status: err.status }),
          origin,
        );
      }
      console.error("[api/v1/comment/tip/prepare] prepare error:", redactRpcError(err));
      return withV1Cors(NextResponse.json({ error: "Prepare failed" }, { status: 500 }), origin);
    }
  } catch (err) {
    console.error("[api/v1/comment/tip/prepare] unexpected error:", redactRpcError(err));
    return withV1Cors(NextResponse.json({ error: "Internal server error" }, { status: 500 }), origin);
  }
}
