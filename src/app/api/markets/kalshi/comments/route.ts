import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getAuthedDbUser } from "@/lib/auth-user";
import { buildCommentTree } from "@/lib/comments";
import { ensureKalshiMarket, isValidKalshiTicker } from "@/lib/kalshi-market";
import { kalshiGetMarkets } from "@/lib/kalshi-public";

export const dynamic = "force-dynamic";

const MAX_BODY = 8000;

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

  const rows = await prisma.comment.findMany({
    where: {
      kalshiMarketId: row.id,
      domainId: null,
      mapPlaceId: null,
      starObjectId: null,
      chainTransactionId: null,
    },
    include: { user: true },
    orderBy: { createdAt: "asc" },
  });

  return NextResponse.json({
    market: {
      id: row.id,
      ticker: row.ticker,
      title: row.title,
      eventTicker: row.eventTicker,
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
    ticker?: unknown;
    body?: unknown;
    parentId?: unknown;
    yes_sub_title?: unknown;
    no_sub_title?: unknown;
    event_ticker?: unknown;
  };
  const ticker = typeof b.ticker === "string" ? b.ticker.trim() : "";
  if (!isValidKalshiTicker(ticker)) {
    return NextResponse.json({ error: "Invalid ticker" }, { status: 400 });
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

  let yesSub = typeof b.yes_sub_title === "string" ? b.yes_sub_title : "";
  let noSub = typeof b.no_sub_title === "string" ? b.no_sub_title : "";
  let eventTicker = typeof b.event_ticker === "string" ? b.event_ticker : "";
  if (!yesSub && !noSub) {
    try {
      const page = await kalshiGetMarkets({ tickers: ticker, limit: "1" });
      const m = page.markets?.[0];
      if (m) {
        yesSub = m.yes_sub_title ?? "";
        noSub = m.no_sub_title ?? "";
        eventTicker = m.event_ticker ?? eventTicker;
      }
    } catch {
      /* title falls back to ticker in ensureKalshiMarket */
    }
  }

  const marketRow = await ensureKalshiMarket(ticker, {
    yes_sub_title: yesSub,
    no_sub_title: noSub,
    event_ticker: eventTicker,
  });

  if (parentId) {
    const parent = await prisma.comment.findFirst({
      where: {
        id: parentId,
        kalshiMarketId: marketRow.id,
        domainId: null,
        mapPlaceId: null,
        starObjectId: null,
        chainTransactionId: null,
      },
    });
    if (!parent) {
      return NextResponse.json({ error: "Parent comment not found" }, { status: 400 });
    }
  }

  const comment = await prisma.comment.create({
    data: {
      kalshiMarketId: marketRow.id,
      domainId: null,
      mapPlaceId: null,
      starObjectId: null,
      chainTransactionId: null,
      userId: authedUser.id,
      parentId,
      body: text,
      score: 1,
    },
  });

  return NextResponse.json({ id: comment.id }, { status: 201 });
}
