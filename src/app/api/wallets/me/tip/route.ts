import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getAuthedDbUser } from "@/lib/auth-user";
import { parseJsonObject } from "@/lib/api-helpers";
import { MICRO_USDC_PER_USDC, parseUsdcToMicro } from "@/lib/format";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";
import { v1CorsHeaders, v1CorsPreflight, withV1Cors } from "@/lib/protocol/cors";
import { TipJarError, transferFromTipJar } from "@/lib/wallets/tip-jar";

export const dynamic = "force-dynamic";

const MIN_TIP_MICRO_USDC = BigInt(10_000); // $0.01 USDC
const MAX_TIP_MICRO_USDC = BigInt(1_000) * MICRO_USDC_PER_USDC; // $1,000 USDC

export async function OPTIONS(req: NextRequest) {
  return v1CorsPreflight(req);
}

/**
 * POST /api/wallets/me/tip
 * Gas-free 1-click USDC tip from the caller's Tip Jar to a commenter's chosen `tipDestination`
 * wallet (`comment_earnings`, `reputation`, or `tip_jar`).
 * Works seamlessly from both commentprotocol.com (Privy JWT) and the browser extension (session token).
 */
export async function POST(req: NextRequest) {
  const origin = req.headers.get("origin");
  const corsHeaders = v1CorsHeaders(origin);

  const rl = await checkRateLimit(`wallet-tip:${getClientIp(req)}`, 30, 60);
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds, corsHeaders);
  }

  const sender = await getAuthedDbUser(req.headers.get("authorization"));
  if (!sender) {
    return withV1Cors(NextResponse.json({ error: "Unauthorized" }, { status: 401 }), origin);
  }

  const body = await parseJsonObject(req);
  if (!body) {
    return withV1Cors(NextResponse.json({ error: "Invalid JSON body." }, { status: 400 }), origin);
  }

  const rawAmount = body.amountUsdc;
  const amountMicro =
    typeof rawAmount === "string" || typeof rawAmount === "number"
      ? parseUsdcToMicro(rawAmount, {
          minMicro: MIN_TIP_MICRO_USDC,
          maxMicro: MAX_TIP_MICRO_USDC,
        })
      : null;

  if (!amountMicro) {
    return withV1Cors(
      NextResponse.json(
        { error: "Enter a valid USDC tip between $0.01 and $1,000.00." },
        { status: 400 }
      ),
      origin
    );
  }

  const recipientUserId =
    typeof body.recipientUserId === "string" ? body.recipientUserId.trim() : "";
  const recipientUsername =
    typeof body.recipientUsername === "string"
      ? body.recipientUsername.trim().replace(/^@/, "")
      : "";
  const recipientWallet =
    typeof body.recipientWallet === "string" ? body.recipientWallet.trim() : "";
  const commentId =
    typeof body.commentId === "string" && body.commentId.trim().length <= 128
      ? body.commentId.trim()
      : null;

  // Resolve recipient user: explicit userId -> commentId author -> username -> walletAddress
  let recipient: { id: string; username: string | null; walletAddress: string | null } | null = null;
  let commentAuthor: { id: string; username: string | null; walletAddress: string | null } | null = null;
  let commentFound = false;

  if (commentId) {
    const [webComment, protoComment] = await Promise.all([
      prisma.comment.findUnique({
        where: { id: commentId },
        select: { user: { select: { id: true, username: true, walletAddress: true } } },
      }),
      prisma.protocolComment.findUnique({
        where: { id: commentId },
        select: {
          authorWallet: true,
          user: { select: { id: true, username: true, walletAddress: true } },
        },
      }),
    ]);
    if (webComment || protoComment) {
      commentFound = true;
    }
    if (webComment?.user) {
      commentAuthor = webComment.user;
    } else if (protoComment?.user) {
      commentAuthor = protoComment.user;
    } else if (protoComment?.authorWallet) {
      commentAuthor = await prisma.user.findFirst({
        where: { walletAddress: protoComment.authorWallet },
        select: { id: true, username: true, walletAddress: true },
      });
    }
  }

  if (recipientUserId) {
    recipient = await prisma.user.findUnique({
      where: { id: recipientUserId },
      select: { id: true, username: true, walletAddress: true },
    });
    // When both recipientUserId and commentId are supplied, verify comment belongs to recipientUserId
    if (commentId) {
      if (!commentFound) {
        return withV1Cors(
          NextResponse.json({ error: "Comment was not found." }, { status: 404 }),
          origin
        );
      }
      if (!commentAuthor || commentAuthor.id !== recipientUserId) {
        return withV1Cors(
          NextResponse.json(
            { error: "Specified comment does not belong to the recipient." },
            { status: 400 }
          ),
          origin
        );
      }
    }
  } else if (commentAuthor) {
    recipient = commentAuthor;
  }

  if (!recipient && recipientUsername) {
    const normalizedUsername = recipientUsername.toLowerCase();
    recipient = await prisma.user.findUnique({
      where: { username: normalizedUsername },
      select: { id: true, username: true, walletAddress: true },
    });
  }

  if (!recipient && recipientWallet) {
    recipient = await prisma.user.findFirst({
      where: {
        OR: [
          { walletAddress: recipientWallet },
          { ethWalletAddress: recipientWallet.toLowerCase() },
        ],
      },
      select: { id: true, username: true, walletAddress: true },
    });
  }

  if (!recipient) {
    return withV1Cors(
      NextResponse.json(
        { error: "Recipient account was not found on Comment Protocol." },
        { status: 404 }
      ),
      origin
    );
  }

  if (recipient.id === sender.id) {
    return withV1Cors(
      NextResponse.json({ error: "You cannot tip yourself." }, { status: 400 }),
      origin
    );
  }

  const senderLabel = sender.username ? `@${sender.username}` : sender.walletAddress?.slice(0, 8) || "a user";
  const recipientLabel = recipient.username
    ? `@${recipient.username}`
    : recipient.walletAddress?.slice(0, 8) || "commenter";

  try {
    const result = await prisma.$transaction((tx) =>
      transferFromTipJar(tx, {
        senderId: sender.id,
        senderLabel,
        recipientId: recipient!.id,
        recipientLabel,
        amountMicroUsdc: amountMicro,
        commentId,
      })
    );

    return withV1Cors(
      NextResponse.json({
        ok: true,
        amountMicroUsdc: amountMicro.toString(),
        recipientUsername: result.recipientUsername,
        recipientLabel,
        recipientWallet: result.destination,
        senderTipJarMicroUsdc: result.senderTipJarMicroUsdc.toString(),
      }),
      origin
    );
  } catch (err) {
    if (err instanceof TipJarError) {
      return withV1Cors(
        NextResponse.json({ error: err.message }, { status: err.status }),
        origin
      );
    }
    console.error("[api/wallets/me/tip] error:", err);
    return withV1Cors(
      NextResponse.json({ error: "Tip failed. Please try again." }, { status: 500 }),
      origin
    );
  }
}
