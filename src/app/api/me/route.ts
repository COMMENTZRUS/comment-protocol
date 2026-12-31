import { createHash } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import {
  extensionBearerRejectedResponse,
  getAuthedDbUser,
  getAuthedPrivyUser,
  isExtensionBearerRejected,
} from "@/lib/auth-user";
import { prisma } from "@/lib/prisma";
import { findPrivyDidsByEmail, isPrivyApiConfigured } from "@/lib/privy";
import { getRedis } from "@/lib/redis";
import { isValidUsername, normalizeUsername } from "@/lib/username";
import {
  computeUserBadges,
  getEarnedBadges,
  invalidateUserBadgeCacheAsync,
  toEarnedEmojiBadges,
} from "@/lib/badges";
import { getGitcoinPassportConfig } from "@/lib/poh/gitcoin-passport";
import {
  hasActiveWorldIdVerification,
  HUMAN_VERIFICATION_COMMENT_THRESHOLD,
  type HumanVerificationProvider,
  type HumanVerificationStatus,
} from "@/lib/poh/human-verification";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";
import {
  firstPartyCorsHeaders,
  firstPartyCorsPreflight,
  isFirstPartyOrigin,
  v1CorsHeaders,
  withFirstPartyCors,
  withV1Cors,
} from "@/lib/protocol/cors";
import { parseJsonObject } from "@/lib/api-helpers";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function withMeVary<T extends Response>(res: T): T {
  const existing = res.headers.get("vary") ?? "";
  const parts = new Set(
    existing
      .split(",")
      .map((v) => v.trim())
      .filter(Boolean),
  );
  const lower = new Set(Array.from(parts, (v) => v.toLowerCase()));
  if (!lower.has("origin")) parts.add("Origin");
  if (!lower.has("authorization")) parts.add("Authorization");
  res.headers.set("Vary", Array.from(parts).join(", "));
  return res;
}

function handleCacheDigest(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex").slice(0, 32);
}

/**
 * H-4: Invalidate distributed `resolve-handles:v1:*` Redis entries when a user updates
 * their public username (or linked email) so L2 apps immediately see the new handle.
 * Strictly fail-open if Redis is unavailable.
 */
async function invalidateResolveHandlesCache(identifiers: {
  emails: Array<string | null | undefined>;
  wallets: Array<string | null | undefined>;
  privyDid?: string | null;
}): Promise<void> {
  const keys = new Set<string>();
  for (const rawEmail of identifiers.emails) {
    const clean = rawEmail?.trim().toLowerCase();
    if (clean) {
      keys.add(`resolve-handles:v1:email:${handleCacheDigest(clean)}`);
    }
  }
  for (const rawWallet of identifiers.wallets) {
    const trimmed = rawWallet?.trim();
    if (!trimmed) continue;
    const normalized =
      trimmed.startsWith("0x") || trimmed.startsWith("0X")
        ? trimmed.toLowerCase()
        : trimmed;
    keys.add(`resolve-handles:v1:wallet:${handleCacheDigest(normalized)}`);
  }
  const cleanDid = identifiers.privyDid?.trim();
  if (cleanDid) {
    keys.add(`resolve-handles:v1:privyDid:${handleCacheDigest(cleanDid)}`);
  }
  if (keys.size === 0) return;

  try {
    const redis = getRedis();
    if (!redis) return;
    await redis.del(...Array.from(keys));
  } catch {
    // Fail-open on optional distributed cache
  }
}

type MeUserRecord = {
  id: string;
  username: string | null;
  about: string | null;
  email: string | null;
  emailVerifiedAt: Date | null;
  emailNotifications: boolean;
  ftdpConsentGranted?: boolean;
  karma: number;
  createdAt: Date;
  walletAddress: string | null;
  ethWalletAddress: string | null;
  preferredPayoutChain: string;
  reputationMicroUsdc: bigint;
  humanityExpiresAt: Date | null;
  gitcoinExpiresAt: Date | null;
  worldIdNullifier?: string | null;
};

export async function OPTIONS(req: NextRequest) {
  const origin = req.headers.get("origin");
  // H-15: Only first-party origins are permitted to PATCH /api/me; non-first-party
  // allowlisted origins (e.g. browser extensions reading GET /api/me) are restricted to GET, OPTIONS.
  if (isFirstPartyOrigin(origin)) {
    const res = firstPartyCorsPreflight(req);
    res.headers.set("Access-Control-Allow-Methods", "GET, PATCH, OPTIONS");
    return res;
  }
  const headers = new Headers(v1CorsHeaders(origin));
  headers.set("Access-Control-Allow-Methods", "GET, OPTIONS");
  return new NextResponse(null, { status: 204, headers });
}

async function buildMePayload(user: MeUserRecord, opts?: { bypassCache?: boolean }) {
  const badgeCatalog = await computeUserBadges(user.id, {
    includePrivy: true,
    bypassCache: opts?.bypassCache,
  });

  const earnedBadges = toEarnedEmojiBadges(badgeCatalog.badges);
  const totalComments = badgeCatalog.totalComments;
  const humanityVerified = badgeCatalog.humanityVerified;
  const gitcoinVerified = badgeCatalog.gitcoinVerified;
  const worldIdVerified = hasActiveWorldIdVerification(user);
  const verified = humanityVerified || gitcoinVerified || worldIdVerified;
  const enforceWhenUnconfigured =
    (process.env.HUMANITY_ENFORCE_WHEN_UNCONFIGURED || "")
      .trim()
      .toLowerCase() === "true";
  const enforcementActive =
    badgeCatalog.humanityConfigured ||
    badgeCatalog.gitcoinConfigured ||
    enforceWhenUnconfigured;
  const reachedThreshold = totalComments >= HUMAN_VERIFICATION_COMMENT_THRESHOLD;
  const provider: HumanVerificationProvider =
    humanityVerified && gitcoinVerified
      ? "both"
      : humanityVerified
        ? "humanity"
        : gitcoinVerified
          ? "gitcoin"
          : worldIdVerified
            ? "worldid"
            : null;

  const humanVerification: HumanVerificationStatus = {
    threshold: HUMAN_VERIFICATION_COMMENT_THRESHOLD,
    commentCount: totalComments,
    remainingFreeComments: Math.max(
      0,
      HUMAN_VERIFICATION_COMMENT_THRESHOLD - totalComments,
    ),
    required: enforcementActive && !verified && reachedThreshold,
    verified,
    eligibleForPrizePools: !enforcementActive || verified || !reachedThreshold,
    provider,
    humanityVerified,
    humanityVerifiedAt: badgeCatalog.humanityVerifiedAt,
    humanityExpiresAt: user.humanityExpiresAt
      ? user.humanityExpiresAt.toISOString()
      : null,
    humanityConfigured: badgeCatalog.humanityConfigured,
    gitcoinVerified,
    gitcoinScore: badgeCatalog.gitcoinScore,
    gitcoinVerifiedAt: badgeCatalog.gitcoinVerifiedAt,
    gitcoinExpiresAt: user.gitcoinExpiresAt
      ? user.gitcoinExpiresAt.toISOString()
      : null,
    gitcoinConfigured: badgeCatalog.gitcoinConfigured,
    gitcoinThreshold: getGitcoinPassportConfig().minScore,
    worldIdVerified,
  };

  return {
    id: user.id,
    username: user.username,
    about: user.about ?? "",
    email: user.email ?? null,
    emailVerified: Boolean(user.email && user.emailVerifiedAt),
    emailNotifications: user.emailNotifications,
    ftdpConsentGranted: user.ftdpConsentGranted ?? true,
    karma: user.karma,
    createdAt: user.createdAt.toISOString(),
    commentCount: totalComments,
    walletAddress: user.walletAddress,
    ethWalletAddress: user.ethWalletAddress,
    preferredPayoutChain: user.preferredPayoutChain,
    reputationMicroUsdc: user.reputationMicroUsdc.toString(),
    // M-V4-17: Use badgeCatalog.reputationUsdc consistently (includes OG69 +$100k boost).
    reputationUsdc: badgeCatalog.reputationUsdc,
    badges: getEarnedBadges(user.karma ?? 0),
    badgeCatalog,
    earnedBadges,
    streakDays: badgeCatalog.streakDays,
    humanityVerified: badgeCatalog.humanityVerified,
    humanityVerifiedAt: badgeCatalog.humanityVerifiedAt,
    gitcoinVerified: badgeCatalog.gitcoinVerified,
    gitcoinScore: badgeCatalog.gitcoinScore,
    gitcoinVerifiedAt: badgeCatalog.gitcoinVerifiedAt,
    worldIdVerified,
    og69Verified: badgeCatalog.og69Verified,
    twitterConnected: badgeCatalog.twitterConnected,
    twitterUsername: badgeCatalog.twitterUsername,
    humanVerification,
  };
}

export async function GET(req: NextRequest) {
  const origin = req.headers.get("origin");
  const rl = await checkRateLimit(`me-get:${getClientIp(req)}`, 60, 60);
  if (!rl.allowed) {
    return withMeVary(rateLimitResponse(rl.retryAfterSeconds, v1CorsHeaders(origin)));
  }

  const user = await getAuthedDbUser(req.headers.get("authorization"));
  if (!user) {
    const unauth = withV1Cors(NextResponse.json({ error: "Unauthorized" }, { status: 401 }), origin);
    unauth.headers.set("Cache-Control", "private, no-store");
    return withMeVary(unauth);
  }
  const payload = await buildMePayload(user);
  const res = withV1Cors(NextResponse.json(payload), origin);
  res.headers.set("Cache-Control", "private, no-store");
  return withMeVary(res);
}

export async function PATCH(req: NextRequest) {
  const origin = req.headers.get("origin");
  const fpHeaders = firstPartyCorsHeaders(origin);
  const rl = await checkRateLimit(`me-patch:${getClientIp(req)}`, 20, 60);
  if (!rl.allowed) {
    return withMeVary(rateLimitResponse(rl.retryAfterSeconds, fpHeaders));
  }

  const authHeader = req.headers.get("authorization");
  if (isExtensionBearerRejected(authHeader)) {
    const rej = withFirstPartyCors(extensionBearerRejectedResponse(), origin);
    rej.headers.set("Cache-Control", "private, no-store");
    return withMeVary(rej);
  }
  const user = await getAuthedPrivyUser(authHeader);
  if (!user) {
    const unauth = withFirstPartyCors(
      NextResponse.json({ error: "Unauthorized" }, { status: 401 }),
      origin,
    );
    unauth.headers.set("Cache-Control", "private, no-store");
    return withMeVary(unauth);
  }

  const raw = await parseJsonObject(req);
  if (!raw) {
    return withMeVary(
      withFirstPartyCors(NextResponse.json({ error: "Invalid JSON" }, { status: 400 }), origin),
    );
  }

  const data: {
    username?: string;
    about?: string | null;
    email?: string | null;
    emailVerifiedAt?: Date | null;
    emailNotifications?: boolean;
    ftdpConsentGranted?: boolean;
  } = {};

  if (raw.username !== undefined) {
    if (typeof raw.username !== "string") {
      return withMeVary(
        withFirstPartyCors(
          NextResponse.json({ error: "Expected username to be a string" }, { status: 400 }),
          origin,
        ),
      );
    }
    const u = normalizeUsername(raw.username);
    if (!isValidUsername(u)) {
      return withMeVary(
        withFirstPartyCors(
          NextResponse.json(
            { error: "Username must be 3–20 chars: letters, numbers, _ or -" },
            { status: 400 },
          ),
          origin,
        ),
      );
    }
    data.username = u;
  }

  if (raw.about !== undefined) {
    if (typeof raw.about !== "string") {
      return withMeVary(
        withFirstPartyCors(
          NextResponse.json({ error: "Expected about to be a string" }, { status: 400 }),
          origin,
        ),
      );
    }
    const trimmed = raw.about.trim();
    if (trimmed.length > 2000) {
      return withMeVary(
        withFirstPartyCors(
          NextResponse.json({ error: "About must be 2,000 characters or fewer" }, { status: 400 }),
          origin,
        ),
      );
    }
    data.about = trimmed || null;
  }

  if (raw.email !== undefined) {
    if (raw.email === null || (typeof raw.email === "string" && raw.email.trim() === "")) {
      data.email = null;
      data.emailVerifiedAt = null;
    } else if (typeof raw.email === "string") {
      const clean = raw.email.trim().toLowerCase();
      if (clean.length > 254 || !EMAIL_RE.test(clean)) {
        return withMeVary(
          withFirstPartyCors(
            NextResponse.json({ error: "Please enter a valid email address." }, { status: 400 }),
            origin,
          ),
        );
      }
      // H-V4-08: Require email to be verified on the caller's Privy account before persisting.
      if (!isPrivyApiConfigured()) {
        return withMeVary(
          withFirstPartyCors(
            NextResponse.json(
              { error: "Email verification is temporarily unavailable." },
              { status: 403 },
            ),
            origin,
          ),
        );
      }
      const matchedDids = await findPrivyDidsByEmail(clean);
      if (!matchedDids.includes(user.privyDid)) {
        return withMeVary(
          withFirstPartyCors(
            NextResponse.json(
              { error: "Email must match a verified email linked to your Privy account." },
              { status: 403 },
            ),
            origin,
          ),
        );
      }
      data.email = clean;
      data.emailVerifiedAt = new Date();
    } else {
      return withMeVary(
        withFirstPartyCors(
          NextResponse.json({ error: "Expected email to be a string" }, { status: 400 }),
          origin,
        ),
      );
    }
  }

  if (raw.emailNotifications !== undefined) {
    if (typeof raw.emailNotifications !== "boolean") {
      return withMeVary(
        withFirstPartyCors(
          NextResponse.json(
            { error: "Expected emailNotifications to be a boolean" },
            { status: 400 },
          ),
          origin,
        ),
      );
    }
    data.emailNotifications = raw.emailNotifications;
  }

  if (raw.ftdpConsentGranted !== undefined) {
    if (typeof raw.ftdpConsentGranted !== "boolean") {
      return withMeVary(
        withFirstPartyCors(
          NextResponse.json(
            { error: "Expected ftdpConsentGranted to be a boolean" },
            { status: 400 },
          ),
          origin,
        ),
      );
    }
    data.ftdpConsentGranted = raw.ftdpConsentGranted;
  }

  if (Object.keys(data).length === 0) {
    return withMeVary(
      withFirstPartyCors(
        NextResponse.json({ error: "No updatable fields provided" }, { status: 400 }),
        origin,
      ),
    );
  }

  try {
    const updatedUser = await prisma.user.update({
      where: { id: user.id },
      data,
    });
    await invalidateUserBadgeCacheAsync(user.id);
    if (
      (data.username !== undefined && data.username !== user.username) ||
      (data.email !== undefined && data.email !== user.email)
    ) {
      await invalidateResolveHandlesCache({
        emails: [user.email, updatedUser.email],
        wallets: [
          user.walletAddress,
          updatedUser.walletAddress,
          user.ethWalletAddress,
          updatedUser.ethWalletAddress,
        ],
        privyDid: user.privyDid,
      });
    }
    const payload = await buildMePayload(updatedUser, { bypassCache: true });
    const res = withFirstPartyCors(NextResponse.json(payload), origin);
    res.headers.set("Cache-Control", "private, no-store");
    return withMeVary(res);
  } catch (e: unknown) {
    const code = e && typeof e === "object" && "code" in e ? (e as { code: string }).code : "";
    if (code === "P2002") {
      return withMeVary(
        withFirstPartyCors(
          NextResponse.json({ error: "Username already taken" }, { status: 409 }),
          origin,
        ),
      );
    }
    throw e;
  }
}
