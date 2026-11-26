import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getAuthedDbUser } from "@/lib/auth-user";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";
import { withV1Cors, v1CorsHeaders } from "@/lib/protocol/cors";
import {
  MULTI_TENANT_OR_PUBLIC_SUFFIX_DOMAINS,
  parseTopicKey,
} from "@/lib/prize-pools/config";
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
    return parseTopicKey("domain", targetId);
  }
  if (targetType === "url") {
    try {
      const u = new URL(targetId);
      if (u.protocol !== "http:" && u.protocol !== "https:") return null;
      return parseTopicKey("domain", u.hostname);
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Links human browser-extension comments (target.type = "url" | "domain") back to
 * an existing domain's RewardPool & PrizePool.
 * Avoids naive 2-label rollup across multi-part public suffixes / multi-tenant hosts.
 */
async function syncExtensionCommentToDomainPool(
  targetType: string,
  targetId: string,
  commentKind: string
): Promise<void> {
  if (commentKind !== "human") return;
  const host = extractDomainHostFromTarget(targetType, targetId);
  if (!host) return;

  const candidates = [host];
  const parts = host.split(".");
  if (parts.length > 2) {
    const lastTwo = parts.slice(-2).join(".");
    const lastThree = parts.slice(-3).join(".");
    if (MULTI_TENANT_OR_PUBLIC_SUFFIX_DOMAINS.has(lastTwo)) {
      // e.g. sub.example.co.uk -> example.co.uk (3 labels), never co.uk or github.io
      if (parts.length > 3 && !MULTI_TENANT_OR_PUBLIC_SUFFIX_DOMAINS.has(lastThree)) {
        candidates.push(lastThree);
      }
    } else {
      candidates.push(lastTwo);
    }
  }

  const domain = await prisma.domain.findFirst({
    where: { hostname: { in: candidates } },
    select: { id: true, hostname: true },
  });
  if (!domain) return;

  const canonicalDomain = parseTopicKey("domain", domain.hostname);
  if (!canonicalDomain) return;

  await Promise.allSettled([
    prisma.rewardPool.updateMany({
      where: { domainId: domain.id },
      data: { commentCount: { increment: 1 } },
    }),
    ensurePrizePool("domain", canonicalDomain, canonicalDomain),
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

  // Per-wallet rate limit prevents comment-spam farming even behind rotating IPs
  const walletRl = await checkRateLimit(
    `v1:comments:post:wallet:${signed.author}`,
    20,
    60
  );
  if (!walletRl.allowed) {
    return rateLimitResponse(walletRl.retryAfterSeconds, v1CorsHeaders(origin));
  }

  const authedUser = await getAuthedDbUser(req.headers.get("authorization"));
  if (authedUser) {
    const userRl = await checkRateLimit(
      `v1:comments:post:user:${authedUser.id}`,
      20,
      60
    );
    if (!userRl.allowed) {
      return rateLimitResponse(userRl.retryAfterSeconds, v1CorsHeaders(origin));
    }
  }

  try {
    const result = await ingestSignedComment(signed, {
      appId,
      userId: authedUser?.id ?? null,
      parentProtocolId,
    });
    // Sync human browser extension URL/domain comments into any matching domain's prize pool
    void syncExtensionCommentToDomainPool(
      signed.target.type,
      signed.target.id,
      signed.comment_kind ?? "human"
    ).catch(() => {});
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
