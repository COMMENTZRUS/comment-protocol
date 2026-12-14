import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import {
  commentScopeData,
  fetchScopedComments,
  parseCommentPostRequest,
  verifyParentInScope,
} from "@/lib/api-helpers";
import { ensureKalshiMarket, isValidKalshiTicker } from "@/lib/kalshi-market";
import { kalshiGetMarkets } from "@/lib/kalshi-public";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const ticker = (req.nextUrl.searchParams.get("ticker") ?? "").trim();
  if (!isValidKalshiTicker(ticker)) {
    return NextResponse.json({ error: "Invalid ticker" }, { status: 400 });
  }

  const row = await prisma.kalshiMarket.findUnique({
    where: { ticker },
  });
  if (!row) {
    return NextResponse.json({
      market: { ticker, title: "", eventTicker: "" },
      comments: [],
    });
  }

  const { tree } = await fetchScopedComments("kalshiMarketId", row.id);

  return NextResponse.json({
    market: {
      id: row.id,
      ticker: row.ticker,
      title: row.title,
      eventTicker: row.eventTicker,
    },
    comments: tree,
  });
}

export async function POST(req: NextRequest) {
  const parsedReq = await parseCommentPostRequest(req, {
    rateLimitPrefix: "kalshi:comments:post",
    limit: 30,
    windowSec: 60,
  });
  if (!parsedReq.ok) {
    return parsedReq.response;
  }
  const { user: authedUser, payload, body: text, parentId } = parsedReq;

  const ticker = typeof payload.ticker === "string" ? payload.ticker.trim() : "";
  if (!isValidKalshiTicker(ticker)) {
    return NextResponse.json({ error: "Invalid ticker" }, { status: 400 });
  }

  let marketRow = await prisma.kalshiMarket.findUnique({ where: { ticker } });
  if (!marketRow) {
    let marketMeta;
    try {
      const page = await kalshiGetMarkets({ tickers: ticker, limit: "5" });
      marketMeta = page.markets?.find((m) => m.ticker === ticker) ?? null;
    } catch {
      return NextResponse.json(
        { error: "Kalshi market verification temporarily unavailable" },
        { status: 502 }
      );
    }
    if (!marketMeta) {
      return NextResponse.json({ error: "Market not found" }, { status: 404 });
    }
    marketRow = await ensureKalshiMarket(ticker, {
      yes_sub_title: marketMeta.yes_sub_title ?? "",
      no_sub_title: marketMeta.no_sub_title ?? "",
      event_ticker: marketMeta.event_ticker ?? "",
    });
  }

  if (parentId) {
    const validParent = await verifyParentInScope("kalshiMarketId", marketRow.id, parentId);
    if (!validParent) {
      return NextResponse.json({ error: "Parent comment not found" }, { status: 400 });
    }
  }

  const comment = await prisma.comment.create({
    data: {
      ...commentScopeData("kalshiMarketId", marketRow.id),
      userId: authedUser.id,
      parentId,
      body: text,
      score: 1,
    },
  });

  return NextResponse.json({ id: comment.id }, { status: 201 });
}
