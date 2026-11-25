import { NextRequest, NextResponse } from "next/server";
import { getAuthedDbUser } from "@/lib/auth-user";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";
import { withV1Cors, v1CorsHeaders } from "@/lib/protocol/cors";
import {
  DuplicateCommentError,
  ingestSignedComment,
  parseCanonicalComment,
  WalletOwnershipError,
} from "@/lib/protocol/service";

const SAFE_INGEST_ERRORS = new Set([
  "Unsupported comment schema",
  "Invalid author wallet",
  "Comment timestamp outside allowed window",
  "parentId mismatch with signed comment",
  "target_hash mismatch",
  "Invalid signature",
  "Unknown appId",
  "Thread gate denied",
  "agent_did required for agent comments",
  "Agent comments not allowed for this app",
  "Invalid comment_kind",
  "Parent comment not found",
  "CID hash mismatch",
]);

function isSafeClientErrorMessage(msg: string): boolean {
  if (SAFE_INGEST_ERRORS.has(msg)) return true;
  if (msg.startsWith("Body must be ")) return true;
  if (msg.startsWith("Minimum ") || msg.startsWith("Requires ")) return true;
  return false;
}

export async function OPTIONS(req: NextRequest) {
  return new NextResponse(null, {
    status: 204,
    headers: v1CorsHeaders(req.headers.get("origin")),
  });
}

export async function POST(req: NextRequest) {
  const origin = req.headers.get("origin");
  const ip = getClientIp(req);
  const rl = await checkRateLimit(`v1:comments:post:${ip}`, 30, 60);
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds, v1CorsHeaders(origin));
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return withV1Cors(
      NextResponse.json({ error: "Invalid JSON" }, { status: 400 }),
      origin,
    );
  }

  if (typeof body !== "object" || body === null) {
    return withV1Cors(
      NextResponse.json({ error: "Invalid request body" }, { status: 400 }),
      origin,
    );
  }

  const appId =
    typeof (body as { appId?: unknown }).appId === "string"
      ? (body as { appId: string }).appId.trim()
      : "";
  const commentRaw = (body as { comment?: unknown }).comment;
  const parentProtocolId =
    typeof (body as { parentId?: unknown }).parentId === "string"
      ? (body as { parentId: string }).parentId
      : null;

  if (!appId) {
    return withV1Cors(NextResponse.json({ error: "appId is required" }, { status: 400 }), origin);
  }

  const signed = parseCanonicalComment(commentRaw);
  if (!signed) {
    return withV1Cors(
      NextResponse.json({ error: "Invalid canonical comment payload" }, { status: 400 }),
      origin,
    );
  }

  const authedUser = await getAuthedDbUser(req.headers.get("authorization"));

  try {
    const result = await ingestSignedComment(signed, {
      appId,
      userId: authedUser?.id ?? null,
      parentProtocolId,
    });
    return withV1Cors(
      NextResponse.json(
        {
          id: result.id,
          cid: result.cid,
          targetHash: result.targetHash,
          commitmentStatus: "pending",
        },
        { status: 201 },
      ),
      origin,
    );
  } catch (err) {
    if (err instanceof DuplicateCommentError) {
      return withV1Cors(NextResponse.json({ error: err.message }, { status: 409 }), origin);
    }
    if (err instanceof WalletOwnershipError) {
      return withV1Cors(NextResponse.json({ error: err.message }, { status: 403 }), origin);
    }
    if (err instanceof Error && isSafeClientErrorMessage(err.message)) {
      return withV1Cors(NextResponse.json({ error: err.message }, { status: 400 }), origin);
    }
    return withV1Cors(
      NextResponse.json({ error: "Could not ingest comment" }, { status: 400 }),
      origin,
    );
  }
}
