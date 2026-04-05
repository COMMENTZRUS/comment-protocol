import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getAuthedDbUser } from "@/lib/auth-user";
import { buildCommentTree } from "@/lib/comments";
import {
  defaultTxLabel,
  ensureChainTransaction,
  isValidTxHash,
  normalizeTxHash,
} from "@/lib/chain-tx";
import { fetchTransactionDetail } from "@/lib/eth-json-rpc";
import { isSupportedChainId } from "@/lib/evm-chains";

export const dynamic = "force-dynamic";

const MAX_BODY = 8000;

function parseChainId(raw: string | null): number | null {
  if (raw == null || raw === "") return null;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || !isSupportedChainId(n)) return null;
  return n;
}

export async function GET(req: NextRequest) {
  const chainId = parseChainId(req.nextUrl.searchParams.get("chainId"));
  const hashRaw = (req.nextUrl.searchParams.get("hash") ?? "").trim();
  const hash = normalizeTxHash(hashRaw);
  if (chainId == null) {
    return NextResponse.json({ error: "Invalid chainId" }, { status: 400 });
  }
  if (!isValidTxHash(hash)) {
    return NextResponse.json({ error: "Invalid transaction hash" }, { status: 400 });
  }

  const row = await prisma.chainTransaction.findUnique({
    where: { chainId_txHash: { chainId, txHash: hash } },
  });
  if (!row) {
    return NextResponse.json({
      chainTx: { chainId, txHash: hash, label: "" },
      comments: [],
    });
  }

  const rows = await prisma.comment.findMany({
    where: {
      chainTransactionId: row.id,
      domainId: null,
      mapPlaceId: null,
      starObjectId: null,
      kalshiMarketId: null,
    },
    include: { user: true },
    orderBy: { createdAt: "asc" },
  });

  return NextResponse.json({
    chainTx: {
      id: row.id,
      chainId: row.chainId,
      txHash: row.txHash,
      label: row.label,
    },
    comments: buildCommentTree(rows),
  });
}

export async function POST(req: NextRequest) {
  const authedUser = await getAuthedDbUser(req.headers.get("authorization"));
  if (!authedUser) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }
  if (typeof body !== "object" || body === null) {
    return NextResponse.json({ error: "Invalid body" }, { status: 400 });
  }
  const b = body as {
    chainId?: unknown;
    hash?: unknown;
    body?: unknown;
    parentId?: unknown;
  };
  const chainId =
    typeof b.chainId === "number"
      ? b.chainId
      : typeof b.chainId === "string"
        ? Number.parseInt(b.chainId, 10)
        : NaN;
  if (!Number.isFinite(chainId) || !isSupportedChainId(chainId)) {
    return NextResponse.json({ error: "Invalid chainId" }, { status: 400 });
  }
  const hashIn = typeof b.hash === "string" ? b.hash.trim() : "";
  const hash = normalizeTxHash(hashIn);
  if (!isValidTxHash(hash)) {
    return NextResponse.json({ error: "Invalid transaction hash" }, { status: 400 });
  }
  if (typeof b.body !== "string") {
    return NextResponse.json({ error: "Expected body string" }, { status: 400 });
  }
  const text = b.body.trim();
  const parentIdRaw = b.parentId;
  const parentId =
    typeof parentIdRaw === "string" && parentIdRaw.length > 0 ? parentIdRaw : null;

  if (text.length === 0 || text.length > MAX_BODY) {
    return NextResponse.json(
      { error: `Body must be 1–${MAX_BODY} characters` },
      { status: 400 }
    );
  }

  let detail;
  try {
    detail = await fetchTransactionDetail(chainId, hash);
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : "RPC failed";
    return NextResponse.json({ error: msg }, { status: 502 });
  }
  if (!detail) {
    return NextResponse.json(
      { error: "Transaction not found on this chain" },
      { status: 404 }
    );
  }

  const txRow = await ensureChainTransaction(
    chainId,
    hash,
    defaultTxLabel(detail)
  );

  if (parentId) {
    const parent = await prisma.comment.findFirst({
      where: {
        id: parentId,
        chainTransactionId: txRow.id,
        domainId: null,
        mapPlaceId: null,
        starObjectId: null,
        kalshiMarketId: null,
      },
    });
    if (!parent) {
      return NextResponse.json({ error: "Parent comment not found" }, { status: 400 });
    }
  }

  const comment = await prisma.comment.create({
    data: {
      chainTransactionId: txRow.id,
      domainId: null,
      mapPlaceId: null,
      starObjectId: null,
      kalshiMarketId: null,
      userId: authedUser.id,
      parentId,
      body: text,
      score: 1,
    },
  });

  return NextResponse.json({ id: comment.id }, { status: 201 });
}
