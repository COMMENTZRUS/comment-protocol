import { NextRequest, NextResponse } from "next/server";
import {
  extensionBearerRejectedResponse,
  getAuthedPrivyUser,
  isExtensionBearerRejected,
} from "@/lib/auth-user";
import {
  HumanityError,
  startHumanityVerification,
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
    const rl = await checkRateLimit(`humanity-start:${ip}`, 15, 60);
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
      returnTo?: unknown;
    } | null;
    const returnTo =
      typeof body?.returnTo === "string" ? body.returnTo : undefined;

    const result = await startHumanityVerification(user.id, returnTo);
    return withFirstPartyCors(NextResponse.json(result), origin);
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
    console.error("[api/v1/humanity/start] unexpected error:", err);
    return withFirstPartyCors(
      NextResponse.json(
        { error: "Could not start Humanity Protocol verification." },
        { status: 500 }
      ),
      origin
    );
  }
}
