import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getAuthedDbUserWithMeta } from "@/lib/auth-user";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";
import { withV1Cors, v1CorsHeaders } from "@/lib/protocol/cors";
import { ensurePrizePool } from "@/lib/prize-pools/service";
import {
  DuplicateCommentError,
  ingestSignedComment,
  parseCanonicalComment,
  WalletOwnershipError,
} from "@/lib/protocol/service";

function extractDomainHostFromTarget(
  targetType: string,
  targetId: string
): string | null {
  if (targetType === "domain") {
    const clean = targetId.trim().toLowerCase().replace(/^www\./, "");
    return clean.includes(".") ? clean : null;
  }
  if (targetType === "url") {
    try {
      const u = new URL(targetId);
      if (u.protocol !== "http:" && u.protocol !== "https:") return null;
      const clean = u.hostname.toLowerCase().replace(/^www\./, "");
      return clean.includes(".") ? clean : null;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Links browser-extension comments (target.type = "url" | "domain") back to the
 * domain's RewardPool & PrizePool so extension commenters immediately count toward
 * the domain's Top 30 leaderboard and 1%/day USDC Multi-Splitter payouts.
 */
async function syncExtensionCommentToDomainPool(
  targetType: string,
  targetId: string
): Promise<void> {
  const host = extractDomainHostFromTarget(targetType, targetId);
  if (!host) return;

  // Match exact host, www.<host>, or parent registrable domain
  const parts = host.split(".");
  const candidates = [host, `www.${host}`];
  if (parts.length > 2) {
    const parent = parts.slice(-2).join(".");
    candidates.push(parent, `www.${parent}`);
  }

  const domain = await prisma.domain.findFirst({
    where: { hostname: { in: candidates } },
    select: { id: true, hostname: true },
  });
  if (!domain) return;

  await Promise.allSettled([
    prisma.rewardPool.updateMany({
      where: { domainId: domain.id },
      data: { commentCount: { increment: 1 } },
    }),
    ensurePrizePool("domain", domain.hostname, domain.hostname),
  ]);
}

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

  const authHeader = req.headers.get("authorization");
  const authed = await getAuthedDbUserWithMeta(authHeader);
  if (authHeader && !authed) {
    return withV1Cors(
      NextResponse.json({ error: "Session expired — please sign in again." }, { status: 401 }),
      origin,
    );
  }

  try {
    const result = await ingestSignedComment(signed, {
      appId,
      userId: authed?.user.id ?? null,
      verifiedExtPubkey: authed?.verifiedExtPubkey ?? null,
      parentProtocolId,
    });
    // Sync browser extension URL/domain comments into any matching domain's prize pool
    await syncExtensionCommentToDomainPool(signed.target.type, signed.target.id).catch(
      () => {}
    );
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
