import { NextRequest, NextResponse } from "next/server";
import { getAuthedDbUser } from "@/lib/auth-user";
import { invalidateUserBadgeCache } from "@/lib/badges";
import {
  GitcoinPassportError,
  verifyGitcoinPassportForUser,
} from "@/lib/poh/gitcoin-passport";
import { getHumanVerificationStatus } from "@/lib/poh/human-verification";
import { v1CorsPreflight, withV1Cors } from "@/lib/protocol/cors";
import {
  checkRateLimit,
  getClientIp,
  rateLimitResponse,
} from "@/lib/rate-limit";

export async function OPTIONS(req: NextRequest) {
  return v1CorsPreflight(req);
}

export async function POST(req: NextRequest) {
  const origin = req.headers.get("origin");
  const ip = getClientIp(req);
  const rl = await checkRateLimit(`humanity-gitcoin-verify:${ip}`, 15, 60);
  if (!rl.allowed) {
    return withV1Cors(rateLimitResponse(rl.retryAfterSeconds), origin);
  }

  const user = await getAuthedDbUser(req.headers.get("authorization"));
  if (!user) {
    return withV1Cors(
      NextResponse.json({ error: "Unauthorized" }, { status: 401 }),
      origin
    );
  }

  const body = (await req.json().catch(() => null)) as {
    address?: unknown;
  } | null;
  const address =
    typeof body?.address === "string" && body.address.trim()
      ? body.address.trim()
      : undefined;

  try {
    const result = await verifyGitcoinPassportForUser(user.id, address);
    invalidateUserBadgeCache(user.id);
    const humanVerification = await getHumanVerificationStatus(user.id);
    return withV1Cors(
      NextResponse.json({
        ok: true,
        score: result.score,
        threshold: result.threshold,
        address: result.address,
        verifiedAt: result.verifiedAt,
        expiresAt: result.expiresAt,
        humanVerification,
      }),
      origin
    );
  } catch (err) {
    if (err instanceof GitcoinPassportError) {
      return withV1Cors(
        NextResponse.json(
          {
            error: err.message,
            ...(err.code ? { code: err.code } : {}),
            ...(err.details ?? {}),
          },
          { status: err.statusCode }
        ),
        origin
      );
    }
    throw err;
  }
}
