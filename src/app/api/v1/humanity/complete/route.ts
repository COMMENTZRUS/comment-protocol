import { NextRequest, NextResponse } from "next/server";
import {
  extensionBearerRejectedResponse,
  getAuthedPrivyUser,
  isExtensionBearerRejected,
} from "@/lib/auth-user";
import { invalidateUserBadgeCacheAsync } from "@/lib/badges";
import { getHumanVerificationStatus } from "@/lib/poh/human-verification";
import {
  completeHumanityVerification,
  HumanityError,
} from "@/lib/poh/humanity-protocol";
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
    const rl = await checkRateLimit(`humanity-complete:${ip}`, 15, 60);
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
      code?: unknown;
      state?: unknown;
    } | null;

    const code = typeof body?.code === "string" ? body.code.trim() : "";
    const state = typeof body?.state === "string" ? body.state.trim() : "";
    if (!code || !state) {
      return withFirstPartyCors(
        NextResponse.json(
          { error: "Missing authorization code or state." },
          { status: 400 }
        ),
        origin
      );
    }

    const result = await completeHumanityVerification(user.id, { code, state });
    await invalidateUserBadgeCacheAsync(user.id);
    const humanVerification = await getHumanVerificationStatus(user.id);
    return withFirstPartyCors(
      NextResponse.json({
        ...result,
        ok: true,
        humanVerification,
      }),
      origin
    );
  } catch (err) {
    if (err instanceof HumanityError) {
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
    console.error("[api/v1/humanity/complete] unexpected error:", err);
    return withFirstPartyCors(
      NextResponse.json(
        { error: "Could not complete Humanity Protocol verification." },
        { status: 500 }
      ),
      origin
    );
  }
}
