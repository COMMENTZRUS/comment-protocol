import { NextRequest, NextResponse } from "next/server";
import { getAuthedDbUser } from "@/lib/auth-user";
import { MAX_COMMENT_JSON_BYTES } from "@/lib/protocol/constants";
import { v1CorsHeaders, v1CorsPreflight, withV1Cors } from "@/lib/protocol/cors";
import { prepareForceIncludePayload } from "@/lib/protocol/force-include";
import {
  PayloadTooLargeError,
  readRequestTextWithLimit,
} from "@/lib/protocol/request-body";
import { redactRpcError } from "@/lib/protocol/rpc";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";

const MAX_PREPARE_BODY_BYTES = MAX_COMMENT_JSON_BYTES + 4096;

export async function OPTIONS(req: NextRequest) {
  return v1CorsPreflight(req);
}

/**
 * POST /api/v1/force-include/prepare
 * Prepares a compact Solana SPL Memo v2 Force-Include payload (and optional unsigned tx)
 * for an already-signed comment or vote so users can bypass any censoring sequencer.
 * Server-sponsored Pinata/Arweave DA uploads for comments are gated behind authentication
 * or strict daily per-IP and global quotas (H-V4-10).
 */
export async function POST(req: NextRequest) {
  const origin = req.headers.get("origin");
  const ip = getClientIp(req);
  const rl = await checkRateLimit(`v1:force-include:prepare:${ip}`, 30, 60);
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds, v1CorsHeaders(origin));
  }

  let rawText: string;
  try {
    rawText = await readRequestTextWithLimit(req, MAX_PREPARE_BODY_BYTES);
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      return withV1Cors(
        NextResponse.json({ error: "Request body too large" }, { status: 413 }),
        origin,
      );
    }
    return withV1Cors(NextResponse.json({ error: "Invalid JSON" }, { status: 400 }), origin);
  }

  let body: {
    kind?: "comment" | "vote";
    appId?: unknown;
    comment?: unknown;
    vote?: unknown;
    feePayer?: unknown;
  };
  try {
    const parsed = JSON.parse(rawText) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return withV1Cors(NextResponse.json({ error: "Invalid JSON" }, { status: 400 }), origin);
    }
    body = parsed as typeof body;
  } catch {
    return withV1Cors(NextResponse.json({ error: "Invalid JSON" }, { status: 400 }), origin);
  }

  if (body.kind !== "comment" && body.kind !== "vote") {
    return withV1Cors(
      NextResponse.json({ error: "kind must be 'comment' or 'vote'" }, { status: 400 }),
      origin,
    );
  }

  // Gate server-sponsored DA uploads (Pinata + Arweave) behind auth or strict daily budgets (H-V4-10).
  const authHeader = req.headers.get("authorization");
  const authedUser = authHeader ? await getAuthedDbUser(authHeader) : null;
  if (authHeader && !authedUser) {
    return withV1Cors(
      NextResponse.json({ error: "Session expired — please sign in again." }, { status: 401 }),
      origin,
    );
  }

  if (body.kind === "comment") {
    if (!authedUser) {
      if (process.env.FORCE_INCLUDE_PREPARE_REQUIRE_AUTH === "true") {
        return withV1Cors(
          NextResponse.json(
            { error: "Authentication required for server-sponsored DA preparation." },
            { status: 401 },
          ),
          origin,
        );
      }
      const [anonIpRl, anonGlobalRl] = await Promise.all([
        checkRateLimit(`v1:fi:prepare:anon:ip:${ip}`, 3, 86_400),
        checkRateLimit("v1:fi:prepare:anon:global", 50, 86_400),
      ]);
      if (!anonIpRl.allowed) {
        return rateLimitResponse(anonIpRl.retryAfterSeconds, v1CorsHeaders(origin));
      }
      if (!anonGlobalRl.allowed) {
        return withV1Cors(
          NextResponse.json(
            { error: "Daily anonymous DA preparation budget reached; sign in or upload directly to Arweave/IPFS." },
            { status: 429 },
          ),
          origin,
        );
      }
    } else {
      const userDailyRl = await checkRateLimit(
        `v1:fi:prepare:user:${authedUser.id}`,
        50,
        86_400,
      );
      if (!userDailyRl.allowed) {
        return rateLimitResponse(userDailyRl.retryAfterSeconds, v1CorsHeaders(origin));
      }
    }
  }

  const appId = typeof body.appId === "string" ? body.appId : undefined;
  const feePayer = typeof body.feePayer === "string" ? body.feePayer : null;

  try {
    const prepared = await prepareForceIncludePayload({
      kind: body.kind,
      appId,
      comment: body.comment,
      vote: body.vote,
      feePayer,
    });
    return withV1Cors(NextResponse.json(prepared), origin);
  } catch (err) {
    return withV1Cors(
      NextResponse.json(
        { error: redactRpcError(err) || "Failed to prepare force-include" },
        { status: 400 },
      ),
      origin,
    );
  }
}
