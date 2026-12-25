import { NextRequest, NextResponse, after } from "next/server";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { getAuthedDbUserWithMeta } from "@/lib/auth-user";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";
import { v1CorsHeaders, v1CorsPreflight, withV1Cors } from "@/lib/protocol/cors";
import { ensurePrizePool } from "@/lib/prize-pools/service";
import { apexHostCandidates, extractApexHostFromTarget } from "@/lib/hostname";
import {
  DuplicateCommentError,
  ingestSignedComment,
  parseCanonicalComment,
  WalletOwnershipError,
} from "@/lib/protocol/service";
import {
  PayloadTooLargeError,
  readRequestTextWithLimit,
} from "@/lib/protocol/request-body";
import { emitFtdpCommentEvent } from "@/lib/ftdp/client";

/**
 * Links browser-extension comments (target.type = "url" | "domain") back to the
 * domain's RewardPool & PrizePool. If no Domain row exists yet on the Websites
 * homepage for this hostname, automatically creates a new $0.00 prize pool domain
 * thread so the discussion appears on `/` immediately.
 */
async function syncExtensionCommentToDomainPool(
  targetType: string,
  targetId: string
): Promise<void> {
  const host = extractApexHostFromTarget(targetType, targetId);
  if (!host) return;

  // Match exact host, www.<host>, or already-minted parent registrable domain
  const parts = host.split(".");
  const candidates = apexHostCandidates(host);
  if (parts.length > 2) {
    const parent = parts.slice(-2).join(".");
    for (const c of apexHostCandidates(parent)) {
      if (!candidates.includes(c)) candidates.push(c);
    }
  }

  let domain = await prisma.domain.findFirst({
    where: { hostname: { in: candidates } },
    select: { id: true, hostname: true },
  });

  if (!domain) {
    try {
      domain = await prisma.domain.create({
        data: {
          hostname: host,
          creationTxSignature: null,
          pool: {
            create: {
              memberCount: 1,
              commentCount: 1,
              dailyDistributionBps: 100,
              prizePoolCents: 0,
            },
          },
        },
        select: { id: true, hostname: true },
      });
      await ensurePrizePool("domain", domain.hostname, domain.hostname);
      return;
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
        domain = await prisma.domain.findUnique({
          where: { hostname: host },
          select: { id: true, hostname: true },
        });
        if (!domain) return;
      } else {
        throw err;
      }
    }
  }

  await Promise.allSettled([
    prisma.rewardPool.upsert({
      where: { domainId: domain.id },
      create: {
        domainId: domain.id,
        memberCount: 0,
        commentCount: 1,
        dailyDistributionBps: 100,
        prizePoolCents: 0,
      },
      update: { commentCount: { increment: 1 } },
    }),
    ensurePrizePool("domain", domain.hostname, domain.hostname),
  ]);
}

const SAFE_INGEST_ERRORS = new Set([
  "Unsupported comment schema",
  "Invalid author wallet",
  "Invalid URL target",
  "Target ID must be normalized",
  "Invalid TopNews target URL",
  "Private board comments are not permitted on public protocol",
  "Authentication required for TopNews headline root",
  "Headline root cannot be a reply",
  "Invalid headline attestation",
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

const MAX_COMMENT_REQUEST_BYTES = 64 * 1024;

function scheduleBackgroundWork(fn: () => Promise<unknown>): void {
  try {
    // Return the promise so Next.js AfterContext holds waitUntil open until FTDP delivery finishes
    after(() => fn().catch(() => {}));
  } catch {
    // Fallback when called outside Next.js request scope (e.g., direct unit tests)
    void fn().catch(() => {});
  }
}

export async function OPTIONS(req: NextRequest) {
  return v1CorsPreflight(req);
}

export async function POST(req: NextRequest) {
  const origin = req.headers.get("origin");
  const ip = getClientIp(req);
  const rl = await checkRateLimit(`v1:comments:post:${ip}`, 30, 60);
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds, v1CorsHeaders(origin));
  }

  let rawText: string;
  try {
    rawText = await readRequestTextWithLimit(req, MAX_COMMENT_REQUEST_BYTES);
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      return withV1Cors(
        NextResponse.json({ error: "Payload too large" }, { status: 413 }),
        origin,
      );
    }
    return withV1Cors(
      NextResponse.json({ error: "Invalid JSON" }, { status: 400 }),
      origin,
    );
  }

  let body: unknown;
  try {
    body = JSON.parse(rawText);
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
      headlineAttestation: req.headers.get("x-topnews-headline-attestation"),
    });
    // Sync browser extension URL/domain comments into any matching domain's prize pool.
    // Skip TopNews board comments/headlines so they don't double-count into `domain:topnews.network`.
    if (appId !== "topnews") {
      await syncExtensionCommentToDomainPool(signed.target.type, signed.target.id).catch(
        () => {}
      );
    }
    // Non-blocking fail-open FTDP L1 dual-write via Next.js after() (gated on Consent Bit 4)
    const rawHeaderConsent = req.headers.get("x-ftdp-consent-flags")?.trim();
    const bodyConsent =
      typeof (body as { ftdpConsentFlags?: unknown }).ftdpConsentFlags === "string"
        ? (body as { ftdpConsentFlags: string }).ftdpConsentFlags.trim()
        : typeof (body as { ftdpConsentFlags?: unknown }).ftdpConsentFlags === "number"
          ? (body as { ftdpConsentFlags: number }).ftdpConsentFlags
          : null;
    const consentFlagsHeader =
      rawHeaderConsent && rawHeaderConsent.length > 0
        ? rawHeaderConsent
        : bodyConsent !== "" && bodyConsent !== null
          ? bodyConsent
          : null;
    scheduleBackgroundWork(() =>
      emitFtdpCommentEvent({
        appId,
        targetHash: result.targetHash,
        authorWallet: signed.author,
        consentFlags: consentFlagsHeader,
      }),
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
