import { NextRequest, NextResponse } from "next/server";
import { getAuthedDbUserWithMeta } from "@/lib/auth-user";
import { v1CorsHeaders, v1CorsPreflight, withV1Cors } from "@/lib/protocol/cors";
import { parseSignedDelete } from "@/lib/protocol/canonical-action";
import { UNSAFE_SINGLE_LINE_RE } from "@/lib/protocol/canonical-comment";
import { deleteProtocolCommentByAuthor, getCommentById } from "@/lib/protocol/service";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";

const SAFE_DELETE_ERRORS = new Set([
  "Comment not found",
  "Signed delete comment_id mismatch",
  "Signed delete comment_cid_hash mismatch",
  "Delete timestamp outside allowed window",
  "Invalid delete signature",
  "Not authorized to delete this comment",
]);

export async function OPTIONS(req: NextRequest) {
  return v1CorsPreflight(req);
}

/**
 * Fetches a single public protocol comment node by ID (including non-hidden direct replies).
 * Returns 404 for unknown, admin-hidden, or author-deleted comments so deleted/private content
 * is never leaked.
 */
export async function GET(
  req: NextRequest,
  context: { params: Promise<{ commentId: string }> },
) {
  const origin = req.headers.get("origin");
  const rl = await checkRateLimit(`v1:comment:get:${getClientIp(req)}`, 120, 60);
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds, v1CorsHeaders(origin));
  }

  const { commentId } = await context.params;
  const cleanId = typeof commentId === "string" ? commentId.trim() : "";
  if (!cleanId || cleanId.length > 128 || UNSAFE_SINGLE_LINE_RE.test(cleanId)) {
    return withV1Cors(NextResponse.json({ error: "Not found" }, { status: 404 }), origin);
  }

  const comment = await getCommentById(cleanId);
  if (!comment) {
    return withV1Cors(NextResponse.json({ error: "Not found" }, { status: 404 }), origin);
  }

  const hasAuth = Boolean(req.headers.get("authorization"));
  const res = withV1Cors(
    NextResponse.json({
      ...comment,
      author: comment.authorUsername,
    }),
    origin,
  );
  res.headers.set(
    "Cache-Control",
    hasAuth ? "private, no-store" : "public, s-maxage=30, stale-while-revalidate=300",
  );
  res.headers.set("Vary", "Origin, Authorization");
  return res;
}

/**
 * Author-signed permanent comment deletion (`delete.v1`).
 * Once signed and queued into `ProtocolActionBatch`, admins cannot un-delete it.
 */
export async function DELETE(
  req: NextRequest,
  context: { params: Promise<{ commentId: string }> },
) {
  const origin = req.headers.get("origin");
  const rl = await checkRateLimit(`v1:comment:delete:${getClientIp(req)}`, 30, 60);
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds, v1CorsHeaders(origin));
  }

  const { commentId } = await context.params;
  const authed = await getAuthedDbUserWithMeta(req.headers.get("authorization"));
  if (!authed) {
    return withV1Cors(NextResponse.json({ error: "Unauthorized" }, { status: 401 }), origin);
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return withV1Cors(NextResponse.json({ error: "Invalid JSON" }, { status: 400 }), origin);
  }

  const rawDelete =
    typeof body === "object" && body !== null
      ? (body as Record<string, unknown>).signedDelete ?? body
      : null;
  const signedDelete = parseSignedDelete(rawDelete);
  if (!signedDelete) {
    return withV1Cors(
      NextResponse.json({ error: "Valid signedDelete (delete.v1) payload required" }, { status: 400 }),
      origin,
    );
  }

  try {
    await deleteProtocolCommentByAuthor(
      commentId,
      authed.user.id,
      signedDelete,
      authed.verifiedExtPubkey,
    );
    return withV1Cors(NextResponse.json({ ok: true, deleted: true }), origin);
  } catch (err) {
    const message =
      err instanceof Error && SAFE_DELETE_ERRORS.has(err.message)
        ? err.message
        : "Delete failed";
    const status =
      message === "Comment not found"
        ? 404
        : message === "Not authorized to delete this comment"
          ? 403
          : 400;
    return withV1Cors(NextResponse.json({ error: message }, { status }), origin);
  }
}
