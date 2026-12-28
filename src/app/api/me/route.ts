import { NextRequest, NextResponse } from "next/server";
import {
  extensionBearerRejectedResponse,
  getAuthedDbUser,
  getAuthedPrivyUser,
  isExtensionBearerRejected,
} from "@/lib/auth-user";
import { prisma } from "@/lib/prisma";
import { findPrivyDidsByEmail, isPrivyApiConfigured } from "@/lib/privy";
import { isValidUsername, normalizeUsername } from "@/lib/username";
import {
  computeUserBadges,
  getEarnedBadges,
  invalidateUserBadgeCacheAsync,
  toEarnedEmojiBadges,
} from "@/lib/badges";
import { getGitcoinPassportConfig } from "@/lib/poh/gitcoin-passport";
import {
  HUMAN_VERIFICATION_COMMENT_THRESHOLD,
  type HumanVerificationProvider,
  type HumanVerificationStatus,
} from "@/lib/poh/human-verification";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";
import { v1CorsHeaders, v1CorsPreflight, withV1Cors } from "@/lib/protocol/cors";
import { parseJsonObject } from "@/lib/api-helpers";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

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
  return v1CorsPreflight(req);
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
  const worldIdVerified = Boolean(user.worldIdNullifier);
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
    return rateLimitResponse(rl.retryAfterSeconds, v1CorsHeaders(origin));
  }

  const user = await getAuthedDbUser(req.headers.get("authorization"));
  if (!user) {
    return withV1Cors(NextResponse.json({ error: "Unauthorized" }, { status: 401 }), origin);
  }
  const payload = await buildMePayload(user);
  const res = withV1Cors(NextResponse.json(payload), origin);
  res.headers.set("Cache-Control", "private, no-store");
  return res;
}

export async function PATCH(req: NextRequest) {
  const origin = req.headers.get("origin");
  const rl = await checkRateLimit(`me-patch:${getClientIp(req)}`, 20, 60);
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds, v1CorsHeaders(origin));
  }

  const authHeader = req.headers.get("authorization");
  if (isExtensionBearerRejected(authHeader)) {
    return withV1Cors(extensionBearerRejectedResponse(), origin);
  }
  const user = await getAuthedPrivyUser(authHeader);
  if (!user) {
    return withV1Cors(NextResponse.json({ error: "Unauthorized" }, { status: 401 }), origin);
  }

  const raw = await parseJsonObject(req);
  if (!raw) {
    return withV1Cors(NextResponse.json({ error: "Invalid JSON" }, { status: 400 }), origin);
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
      return withV1Cors(
        NextResponse.json({ error: "Expected username to be a string" }, { status: 400 }),
        origin
      );
    }
    const u = normalizeUsername(raw.username);
    if (!isValidUsername(u)) {
      return withV1Cors(
        NextResponse.json(
          { error: "Username must be 3–20 chars: letters, numbers, _ or -" },
          { status: 400 }
        ),
        origin
      );
    }
    data.username = u;
  }

  if (raw.about !== undefined) {
    if (typeof raw.about !== "string") {
      return withV1Cors(
        NextResponse.json({ error: "Expected about to be a string" }, { status: 400 }),
        origin
      );
    }
    const trimmed = raw.about.trim();
    if (trimmed.length > 2000) {
      return withV1Cors(
        NextResponse.json({ error: "About must be 2,000 characters or fewer" }, { status: 400 }),
        origin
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
        return withV1Cors(
          NextResponse.json({ error: "Please enter a valid email address." }, { status: 400 }),
          origin
        );
      }
      // H-V4-08: Require email to be verified on the caller's Privy account before persisting.
      if (!isPrivyApiConfigured()) {
        return withV1Cors(
          NextResponse.json(
            { error: "Email verification is temporarily unavailable." },
            { status: 403 }
          ),
          origin
        );
      }
      const matchedDids = await findPrivyDidsByEmail(clean);
      if (!matchedDids.includes(user.privyDid)) {
        return withV1Cors(
          NextResponse.json(
            { error: "Email must match a verified email linked to your Privy account." },
            { status: 403 }
          ),
          origin
        );
      }
      data.email = clean;
      data.emailVerifiedAt = new Date();
    } else {
      return withV1Cors(
        NextResponse.json({ error: "Expected email to be a string" }, { status: 400 }),
        origin
      );
    }
  }

  if (raw.emailNotifications !== undefined) {
    if (typeof raw.emailNotifications !== "boolean") {
      return withV1Cors(
        NextResponse.json(
          { error: "Expected emailNotifications to be a boolean" },
          { status: 400 }
        ),
        origin
      );
    }
    data.emailNotifications = raw.emailNotifications;
  }

  if (raw.ftdpConsentGranted !== undefined) {
    if (typeof raw.ftdpConsentGranted !== "boolean") {
      return withV1Cors(
        NextResponse.json(
          { error: "Expected ftdpConsentGranted to be a boolean" },
          { status: 400 }
        ),
        origin
      );
    }
    data.ftdpConsentGranted = raw.ftdpConsentGranted;
  }

  if (Object.keys(data).length === 0) {
    return withV1Cors(
      NextResponse.json({ error: "No updatable fields provided" }, { status: 400 }),
      origin
    );
  }

  try {
    const updatedUser = await prisma.user.update({
      where: { id: user.id },
      data,
    });
    await invalidateUserBadgeCacheAsync(user.id);
    const payload = await buildMePayload(updatedUser, { bypassCache: true });
    const res = withV1Cors(NextResponse.json(payload), origin);
    res.headers.set("Cache-Control", "private, no-store");
    return res;
  } catch (e: unknown) {
    const code = e && typeof e === "object" && "code" in e ? (e as { code: string }).code : "";
    if (code === "P2002") {
      return withV1Cors(
        NextResponse.json({ error: "Username already taken" }, { status: 409 }),
        origin
      );
    }
    throw e;
  }
}
