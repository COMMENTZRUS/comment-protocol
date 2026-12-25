import { NextRequest, NextResponse, after } from "next/server";
import { prisma } from "@/lib/prisma";
import { getAuthedDbUserWithMeta } from "@/lib/auth-user";
import { v1CorsHeaders, v1CorsPreflight, withV1Cors } from "@/lib/protocol/cors";
import { parseSignedVote } from "@/lib/protocol/canonical-action";
import {
  PayloadTooLargeError,
  readRequestTextWithLimit,
} from "@/lib/protocol/request-body";
import { voteProtocolComment } from "@/lib/protocol/service";
import { emitFtdpVoteEvent } from "@/lib/ftdp/client";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";

const SAFE_VOTE_ERRORS = new Set([
  "Comment not found",
  "Cannot vote on your own comment",
  "Signed vote payload required",
  "Signed vote required to modify signed vote",
  "Signed vote comment_id mismatch",
  "Signed vote comment_cid_hash mismatch",
  "Signed vote value mismatch",
  "Vote timestamp outside allowed window",
  "Invalid vote signature",
  "Signed vote voter key not linked to authenticated session",
  "Vote signature or nonce already used",
  "Stale vote timestamp or nonce",
]);

const MAX_VOTE_REQUEST_BYTES = 16 * 1024;

function scheduleBackgroundWork(fn: () => Promise<unknown>): void {
  try {
    after(() => fn().catch(() => {}));
  } catch {
    void fn().catch(() => {});
  }
}

export async function OPTIONS(req: NextRequest) {
  return v1CorsPreflight(req);
}

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ commentId: string }> },
) {
  const origin = req.headers.get("origin");
  const rl = await checkRateLimit(`v1:comment:vote:${getClientIp(req)}`, 60, 60);
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds, v1CorsHeaders(origin));
  }

  const { commentId } = await context.params;

  const authed = await getAuthedDbUserWithMeta(req.headers.get("authorization"));
  if (!authed) {
    return withV1Cors(NextResponse.json({ error: "Unauthorized" }, { status: 401 }), origin);
  }

  let rawText: string;
  try {
    rawText = await readRequestTextWithLimit(req, MAX_VOTE_REQUEST_BYTES);
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      return withV1Cors(NextResponse.json({ error: "Payload too large" }, { status: 413 }), origin);
    }
    return withV1Cors(NextResponse.json({ error: "Invalid JSON" }, { status: 400 }), origin);
  }

  let body: unknown;
  try {
    body = JSON.parse(rawText);
  } catch {
    return withV1Cors(NextResponse.json({ error: "Invalid JSON" }, { status: 400 }), origin);
  }

  const record = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
  const rawSignedVote = record.signedVote;
  const parsedSignedVote = rawSignedVote !== undefined ? parseSignedVote(rawSignedVote) : null;
  if (rawSignedVote !== undefined && !parsedSignedVote) {
    return withV1Cors(
      NextResponse.json({ error: "Malformed signedVote payload" }, { status: 400 }),
      origin,
    );
  }

  const rawVoteType =
    record.voteType ??
    (parsedSignedVote?.value === 1
      ? "up"
      : parsedSignedVote?.value === -1
        ? "down"
        : parsedSignedVote?.value === 0
          ? "retract"
          : undefined);

  if (rawVoteType !== "up" && rawVoteType !== "down" && rawVoteType !== "retract") {
    return withV1Cors(
      NextResponse.json({ error: "voteType must be 'up', 'down', or 'retract'" }, { status: 400 }),
      origin,
    );
  }

  try {
    const result = await voteProtocolComment(
      commentId,
      authed.user.id,
      rawVoteType,
      {
        signedVote: parsedSignedVote ?? undefined,
        verifiedExtPubkey: authed.verifiedExtPubkey,
      },
    );
    const updated = await prisma.protocolComment.findUnique({
      where: { id: commentId },
      select: { score: true, appId: true, targetHash: true },
    });
    // Non-blocking fail-open FTDP L1 dual-write via Next.js after() (gated on Consent Bit 4)
    const rawHeaderConsent = req.headers.get("x-ftdp-consent-flags")?.trim();
    const bodyConsent =
      typeof record.ftdpConsentFlags === "string"
        ? record.ftdpConsentFlags.trim()
        : typeof record.ftdpConsentFlags === "number"
          ? record.ftdpConsentFlags
          : null;
    const consentFlagsHeader =
      rawHeaderConsent && rawHeaderConsent.length > 0
        ? rawHeaderConsent
        : bodyConsent !== "" && bodyConsent !== null
          ? bodyConsent
          : null;
    if (updated && result.changed !== false) {
      scheduleBackgroundWork(() =>
        emitFtdpVoteEvent({
          appId: updated.appId,
          targetHash: updated.targetHash,
          voterSubject: parsedSignedVote?.voter ?? authed.user.walletAddress ?? authed.user.id,
          consentFlags: consentFlagsHeader,
        }),
      );
    }
    return withV1Cors(
      NextResponse.json({ ok: true, score: updated?.score ?? 0, signed: result.signed }),
      origin,
    );
  } catch (err) {
    const message =
      err instanceof Error && SAFE_VOTE_ERRORS.has(err.message) ? err.message : "Vote failed";
    const status = message === "Comment not found" ? 404 : 400;
    return withV1Cors(NextResponse.json({ error: message }, { status }), origin);
  }
}
