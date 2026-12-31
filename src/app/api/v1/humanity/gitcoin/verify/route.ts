import { NextRequest, NextResponse } from "next/server";
import {
  extensionBearerRejectedResponse,
  getAuthedPrivyUser,
  isExtensionBearerRejected,
} from "@/lib/auth-user";
import { invalidateUserBadgeCacheAsync } from "@/lib/badges";
import {
  GitcoinPassportError,
  verifyGitcoinPassportForUser,
} from "@/lib/poh/gitcoin-passport";
import { getHumanVerificationStatus } from "@/lib/poh/human-verification";
import {
  firstPartyCorsHeaders,
  firstPartyCorsPreflight,
  withFirstPartyCors,
} from "@/lib/protocol/cors";
import {
  checkRateLimit,
  getClientIp,
  rateLimitResponse,
} from "@/lib/rate-limit";

export async function OPTIONS(req: NextRequest) {
  return firstPartyCorsPreflight(req);
}

export async function POST(req: NextRequest) {
  const origin = req.headers.get("origin");
  try {
    const ip = getClientIp(req);
    const rl = await checkRateLimit(`humanity-gitcoin-verify:${ip}`, 15, 60);
    if (!rl.allowed) {
      return rateLimitResponse(rl.retryAfterSeconds, firstPartyCorsHeaders(origin));
    }

    const authHeader = req.headers.get("authorization");
    if (isExtensionBearerRejected(authHeader)) {
      return extensionBearerRejectedResponse(firstPartyCorsHeaders(origin));
    }

    const user = await getAuthedPrivyUser(authHeader);
    if (!user) {
      return withFirstPartyCors(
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

    // M-V4-16: Early guard against overwriting an already-bound Gitcoin Passport address.
    if (
      address &&
      user.gitcoinPassportAddress &&
      user.gitcoinPassportAddress.trim().toLowerCase() !== address.toLowerCase()
    ) {
      return withFirstPartyCors(
        NextResponse.json(
          {
            error:
              "Your account is already verified with a different Gitcoin Passport address.",
            code: "GITCOIN_ADDRESS_IMMUTABLE",
          },
          { status: 409 }
        ),
        origin
      );
    }

    const result = await verifyGitcoinPassportForUser(user.id, address);
    await invalidateUserBadgeCacheAsync(user.id);
    const humanVerification = await getHumanVerificationStatus(user.id);
    return withFirstPartyCors(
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
      return withFirstPartyCors(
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
    console.error("[api/v1/humanity/gitcoin/verify] unexpected error:", err);
    return withFirstPartyCors(
      NextResponse.json(
        { error: "Could not complete Gitcoin Passport verification." },
        { status: 500 }
      ),
      origin
    );
  }
}
