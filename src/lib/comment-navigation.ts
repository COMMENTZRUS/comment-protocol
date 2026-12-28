export type ThreadContext =
  | { mode: "domain"; hostname: string; pageUrl?: string }
  | { mode: "place"; lat: number; lng: number; label?: string }
  | { mode: "podcast"; podcastId: string }
  | { mode: "star"; simbadOid: string }
  | { mode: "kalshi"; ticker: string }
  | { mode: "chainTx"; chainId: number; txHash: string };

export type EmbedNavigationOptions = {
  embedMode?: boolean;
  embedTheme?: "light" | "dark";
  embedId?: string;
};

export function commentVotesUrl(ctx: ThreadContext): string {
  if (ctx.mode === "domain") {
    const q = new URLSearchParams({ hostname: ctx.hostname });
    if (ctx.pageUrl) q.set("pageUrl", ctx.pageUrl);
    return `/api/me/comment-votes?${q.toString()}`;
  }
  if (ctx.mode === "place") {
    return `/api/me/comment-votes?placeLat=${ctx.lat}&placeLng=${ctx.lng}`;
  }
  if (ctx.mode === "podcast") {
    return `/api/me/comment-votes?podcastId=${encodeURIComponent(ctx.podcastId)}`;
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
  replyToCommentId: string,
  embedOptions?: EmbedNavigationOptions
): string {
  if (ctx.mode === "domain") {
    const q = new URLSearchParams();
    if (embedOptions?.embedMode && embedOptions.embedTheme === "dark") {
      q.set("theme", "dark");
    }
    if (embedOptions?.embedMode && embedOptions.embedId) {
      q.set("embedId", embedOptions.embedId);
    }
    if (ctx.pageUrl) q.set("url", ctx.pageUrl);
    q.set("reply", replyToCommentId);
    const prefix = embedOptions?.embedMode ? "/embed" : "/thread";
    return `${prefix}/${encodeURIComponent(ctx.hostname)}?${q.toString()}`;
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
  if (ctx.mode === "podcast") {
    const q = new URLSearchParams({
      id: ctx.podcastId,
      reply: replyToCommentId,
    });
    return `/podcasts?${q.toString()}`;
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

export function threadBaseUrl(
  ctx: ThreadContext,
  embedOptions?: EmbedNavigationOptions
): string {
  if (ctx.mode === "domain") {
    const q = new URLSearchParams();
    if (embedOptions?.embedMode && embedOptions.embedTheme === "dark") {
      q.set("theme", "dark");
    }
    if (embedOptions?.embedMode && embedOptions.embedId) {
      q.set("embedId", embedOptions.embedId);
    }
    if (ctx.pageUrl) q.set("url", ctx.pageUrl);
    const prefix = embedOptions?.embedMode ? "/embed" : "/thread";
    const qs = q.toString();
    return qs
      ? `${prefix}/${encodeURIComponent(ctx.hostname)}?${qs}`
      : `${prefix}/${encodeURIComponent(ctx.hostname)}`;
  }
  if (ctx.mode === "place") {
    const q = new URLSearchParams({
      lat: String(ctx.lat),
      lng: String(ctx.lng),
    });
    if (ctx.label) q.set("label", ctx.label);
    return `/locations?${q.toString()}`;
  }
  if (ctx.mode === "podcast") {
    return `/podcasts?id=${encodeURIComponent(ctx.podcastId)}`;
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
