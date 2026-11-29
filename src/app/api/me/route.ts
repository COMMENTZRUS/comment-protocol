import { NextRequest, NextResponse } from "next/server";
import { getAuthedDbUser } from "@/lib/auth-user";
import { prisma } from "@/lib/prisma";
import { isValidUsername, normalizeUsername } from "@/lib/username";
import { getEarnedBadges } from "@/lib/badges";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";
import { v1CorsHeaders, withV1Cors } from "@/lib/protocol/cors";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export async function OPTIONS(req: NextRequest) {
  return new NextResponse(null, {
    status: 204,
    headers: v1CorsHeaders(req.headers.get("origin")),
  });
}

async function buildMePayload(userId: string) {
  const [user, commentCount, protocolCommentCount] = await Promise.all([
    prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        username: true,
        about: true,
        email: true,
        emailNotifications: true,
        karma: true,
        createdAt: true,
        walletAddress: true,
        ethWalletAddress: true,
        preferredPayoutChain: true,
        reputationMicroUsdc: true,
      },
    }),
    prisma.comment.count({ where: { userId } }),
    prisma.protocolComment.count({ where: { userId } }),
  ]);

  if (!user) return null;

  return {
    id: user.id,
    username: user.username,
    about: user.about ?? "",
    email: user.email ?? null,
    emailNotifications: user.emailNotifications,
    karma: user.karma,
    createdAt: user.createdAt.toISOString(),
    commentCount: commentCount + protocolCommentCount,
    walletAddress: user.walletAddress,
    ethWalletAddress: user.ethWalletAddress,
    preferredPayoutChain: user.preferredPayoutChain,
    reputationMicroUsdc: user.reputationMicroUsdc.toString(),
    badges: getEarnedBadges(user.karma ?? 0),
  };
}

export async function GET(req: NextRequest) {
  const origin = req.headers.get("origin");
  const user = await getAuthedDbUser(req.headers.get("authorization"));
  if (!user) {
    return withV1Cors(NextResponse.json({ error: "Unauthorized" }, { status: 401 }), origin);
  }
  const payload = await buildMePayload(user.id);
  if (!payload) {
    return withV1Cors(NextResponse.json({ error: "User not found" }, { status: 404 }), origin);
  }
  return withV1Cors(NextResponse.json(payload), origin);
}

export async function PATCH(req: NextRequest) {
  const origin = req.headers.get("origin");
  const rl = await checkRateLimit(`me-patch:${getClientIp(req)}`, 20, 60);
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds, v1CorsHeaders(origin));
  }

  const user = await getAuthedDbUser(req.headers.get("authorization"));
  if (!user) {
    return withV1Cors(NextResponse.json({ error: "Unauthorized" }, { status: 401 }), origin);
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return withV1Cors(NextResponse.json({ error: "Invalid JSON" }, { status: 400 }), origin);
  }
  if (typeof body !== "object" || body === null) {
    return withV1Cors(NextResponse.json({ error: "Invalid request body" }, { status: 400 }), origin);
  }

  const raw = body as {
    username?: unknown;
    about?: unknown;
    email?: unknown;
    emailNotifications?: unknown;
  };

  const data: {
    username?: string;
    about?: string | null;
    email?: string | null;
    emailNotifications?: boolean;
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
    } else if (typeof raw.email === "string") {
      const clean = raw.email.trim().toLowerCase();
      if (clean.length > 254 || !EMAIL_RE.test(clean)) {
        return withV1Cors(
          NextResponse.json({ error: "Please enter a valid email address." }, { status: 400 }),
          origin
        );
      }
      data.email = clean;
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

  if (Object.keys(data).length === 0) {
    return withV1Cors(
      NextResponse.json({ error: "No updatable fields provided" }, { status: 400 }),
      origin
    );
  }

  try {
    await prisma.user.update({
      where: { id: user.id },
      data,
    });
    const payload = await buildMePayload(user.id);
    return withV1Cors(NextResponse.json(payload), origin);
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
