export type ThreadContext =
  | { mode: "domain"; hostname: string }
  | { mode: "place"; lat: number; lng: number; label?: string }
  | { mode: "star"; simbadOid: string };

export function commentVotesUrl(ctx: ThreadContext): string {
  if (ctx.mode === "domain") {
    return `/api/me/comment-votes?hostname=${encodeURIComponent(ctx.hostname)}`;
  }
  if (ctx.mode === "place") {
    return `/api/me/comment-votes?placeLat=${ctx.lat}&placeLng=${ctx.lng}`;
  }
  return `/api/me/comment-votes?starOid=${encodeURIComponent(ctx.simbadOid)}`;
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
  const q = new URLSearchParams({
    oid: ctx.simbadOid,
    reply: replyToCommentId,
  });
  return `/stars?${q.toString()}`;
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
  return `/stars?oid=${encodeURIComponent(ctx.simbadOid)}`;
}
