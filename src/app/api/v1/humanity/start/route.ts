import { NextRequest, NextResponse } from "next/server";
import { getAuthedDbUser } from "@/lib/auth-user";
import {
  HumanityError,
  startHumanityVerification,
} from "@/lib/poh/humanity-protocol";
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
  const rl = await checkRateLimit(`humanity-start:${ip}`, 15, 60);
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
    returnTo?: unknown;
  } | null;
  const returnTo =
    typeof body?.returnTo === "string" ? body.returnTo : undefined;

  try {
    const result = await startHumanityVerification(user.id, returnTo);
    return withV1Cors(NextResponse.json(result), origin);
  } catch (err) {
    if (err instanceof HumanityError) {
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
