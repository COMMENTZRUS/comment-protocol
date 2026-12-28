import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import {
  applyEdgeCacheHeaders,
  commentScopeData,
  fetchScopedComments,
  parseCommentPostRequest,
  verifyParentInScope,
} from "@/lib/api-helpers";
import {
  defaultSolanaTxLabel,
  defaultTxLabel,
  ensureChainTransaction,
  isValidTxId,
  normalizeTxId,
} from "@/lib/chain-tx";
import { fetchTxDetail } from "@/lib/tx-fetch";
import { parseSupportedChainId, txChainVm } from "@/lib/evm-chains";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const rl = await checkRateLimit(`txs:comments:get:${getClientIp(req)}`, 60, 60);
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds);
  }

  const chainId = parseSupportedChainId(req.nextUrl.searchParams.get("chainId"));
  const hashRaw = (req.nextUrl.searchParams.get("hash") ?? "").trim();
  if (chainId === null) {
    return NextResponse.json({ error: "Invalid chainId" }, { status: 400 });
  }
  if (hashRaw.length > 200 || !isValidTxId(chainId, hashRaw)) {
    return NextResponse.json({ error: "Invalid transaction id" }, { status: 400 });
  }
  const hash = normalizeTxId(chainId, hashRaw);

  const row = await prisma.chainTransaction.findUnique({
    where: { chainId_txHash: { chainId, txHash: hash } },
  });
  if (!row) {
    return NextResponse.json({
      chainTx: { chainId, txHash: hash, label: "" },
      comments: [],
    });
  }

  const { tree } = await fetchScopedComments("chainTransactionId", row.id);

  return applyEdgeCacheHeaders(
    NextResponse.json({
      chainTx: {
        id: row.id,
        chainId: row.chainId,
        txHash: row.txHash,
        label: row.label,
      },
      comments: tree,
    }),
    req,
    "public, s-maxage=30, stale-while-revalidate=300"
  );
}

export async function POST(req: NextRequest) {
  const parsedReq = await parseCommentPostRequest(req, {
    rateLimitPrefix: "txs:comments:post",
    limit: 30,
    windowSec: 60,
  });
  if (!parsedReq.ok) {
    return parsedReq.response;
  }
  const { user: authedUser, payload, body: text, parentId } = parsedReq;

  const chainIdRaw =
    typeof payload.chainId === "number" || typeof payload.chainId === "string"
      ? payload.chainId
      : null;
  const chainId = parseSupportedChainId(chainIdRaw);
  if (chainId === null) {
    return NextResponse.json({ error: "Invalid chainId" }, { status: 400 });
  }
  const hashIn = typeof payload.hash === "string" ? payload.hash.trim() : "";
  if (hashIn.length > 200 || !isValidTxId(chainId, hashIn)) {
    return NextResponse.json({ error: "Invalid transaction id" }, { status: 400 });
  }
  const hash = normalizeTxId(chainId, hashIn);

  let txRow = await prisma.chainTransaction.findUnique({
    where: { chainId_txHash: { chainId, txHash: hash } },
  });
  if (!txRow) {
    let detail;
    try {
      detail = await fetchTxDetail(chainId, hash);
    } catch {
      return NextResponse.json(
        { error: "Blockchain RPC temporarily unavailable" },
        { status: 502 }
      );
    }
    if (!detail) {
      return NextResponse.json(
        { error: "Transaction not found on this chain" },
        { status: 404 }
      );
    }

    const autoLabel =
      txChainVm(chainId) === "solana"
        ? defaultSolanaTxLabel(detail)
        : defaultTxLabel(detail);

    txRow = await ensureChainTransaction(chainId, hashIn, autoLabel);
  }

  if (parentId) {
    const validParent = await verifyParentInScope(
      "chainTransactionId",
      txRow.id,
      parentId
    );
    if (!validParent) {
      return NextResponse.json({ error: "Parent comment not found" }, { status: 400 });
    }
  }

  const comment = await prisma.comment.create({
    data: {
      ...commentScopeData("chainTransactionId", txRow.id),
      userId: authedUser.id,
      parentId,
      body: text,
      score: 1,
    },
  });

  return NextResponse.json({ id: comment.id }, { status: 201 });
}
