export type ThreadContext =
  | { mode: "domain"; hostname: string }
  | { mode: "place"; lat: number; lng: number; label?: string }
  | { mode: "star"; simbadOid: string }
  | { mode: "kalshi"; ticker: string }
  | { mode: "chainTx"; chainId: number; txHash: string };

export function commentVotesUrl(ctx: ThreadContext): string {
  if (ctx.mode === "domain") {
    return `/api/me/comment-votes?hostname=${encodeURIComponent(ctx.hostname)}`;
  }
  if (ctx.mode === "place") {
    return `/api/me/comment-votes?placeLat=${ctx.lat}&placeLng=${ctx.lng}`;
  }
  if (ctx.mode === "star") {
    return `/api/me/comment-votes?starOid=${encodeURIComponent(ctx.simbadOid)}`;
  }
  if (ctx.mode === "kalshi") {
    return `/api/me/comment-votes?kalshiTicker=${encodeURIComponent(ctx.ticker)}`;
  }
  return `/api/me/comment-votes?txChainId=${ctx.chainId}&txHash=${encodeURIComponent(ctx.txHash)}`;
}

export function threadReplyUrl(
  ctx: ThreadContext,
  replyToCommentId: string
): string {
  if (ctx.mode === "domain") {
    return `/thread/${encodeURIComponent(ctx.hostname)}?reply=${encodeURIComponent(replyToCommentId)}`;
  }
  if (ctx.mode === "place") {
    const q = new URLSearchParams({
      lat: String(ctx.lat),
      lng: String(ctx.lng),
      reply: replyToCommentId,
    });
    if (ctx.label) q.set("label", ctx.label);
    return `/locations?${q.toString()}`;
  }
  if (ctx.mode === "star") {
    const q = new URLSearchParams({
      oid: ctx.simbadOid,
      reply: replyToCommentId,
    });
    return `/stars?${q.toString()}`;
  }
  if (ctx.mode === "kalshi") {
    const q = new URLSearchParams({
      ticker: ctx.ticker,
      reply: replyToCommentId,
    });
    return `/markets?${q.toString()}`;
  }
  const q = new URLSearchParams({
    chain: String(ctx.chainId),
    hash: ctx.txHash,
    reply: replyToCommentId,
  });
  return `/txs?${q.toString()}`;
}

export function threadBaseUrl(ctx: ThreadContext): string {
  if (ctx.mode === "domain") {
    return `/thread/${encodeURIComponent(ctx.hostname)}`;
  }
  if (ctx.mode === "place") {
    const q = new URLSearchParams({
      lat: String(ctx.lat),
      lng: String(ctx.lng),
    });
    if (ctx.label) q.set("label", ctx.label);
    return `/locations?${q.toString()}`;
  }
  if (ctx.mode === "star") {
    return `/stars?oid=${encodeURIComponent(ctx.simbadOid)}`;
  }
  if (ctx.mode === "kalshi") {
    return `/markets?ticker=${encodeURIComponent(ctx.ticker)}`;
  }
  const q = new URLSearchParams({
    chain: String(ctx.chainId),
    hash: ctx.txHash,
  });
  return `/txs?${q.toString()}`;
}
