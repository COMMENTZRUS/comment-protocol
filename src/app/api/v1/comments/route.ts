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
  PermanentValidationError,
  SAFE_INGEST_ERRORS,
  WalletOwnershipError,
} from "@/lib/protocol/service";
import {
  PayloadTooLargeError,
  readRequestTextWithLimit,
} from "@/lib/protocol/request-body";
import { emitFtdpCommentEvent } from "@/lib/ftdp/client";

/**
 * Links browser-extension comments (target.type = "url" | "domain") back to the
 * domain's RewardPool & PrizePool.
 * H-V4-09: Never auto-creates `Domain`, `RewardPool`, or `PrizePool` rows on
 * unauthenticated comments — unauthenticated posts only increment an existing
 * `RewardPool` counter so disposable keys cannot bypass the paid domain-mint gate
 * or evict paid domains from `GET /api/domains`.
 */
async function syncExtensionCommentToDomainPool(
  targetType: string,
  targetId: string,
  isAuthenticated: boolean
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
    if (!isAuthenticated) {
      return;
    }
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

  if (!isAuthenticated) {
    // Only bump an already-existing RewardPool row; never create RewardPool or PrizePool unauthed.
    await prisma.rewardPool.updateMany({
      where: { domainId: domain.id },
      data: { commentCount: { increment: 1 } },
    });
    return;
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
      await syncExtensionCommentToDomainPool(
        signed.target.type,
        signed.target.id,
        Boolean(authed),
      ).catch(() => {});
    }
    // Non-blocking fail-open FTDP L1 dual-write via Next.js after() (gated on authenticated session
    // + explicit Consent Bit 4 so unauthenticated callers cannot spoof consent headers, M-V4-31).
    if (authed) {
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
      if (consentFlagsHeader !== null) {
        scheduleBackgroundWork(() =>
          emitFtdpCommentEvent({
            appId,
            targetHash: result.targetHash,
            authorWallet: signed.author,
            consentFlags: consentFlagsHeader,
          }),
        );
      }
    }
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
    if (err instanceof PermanentValidationError) {
      return withV1Cors(NextResponse.json({ error: err.message }, { status: 400 }), origin);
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
