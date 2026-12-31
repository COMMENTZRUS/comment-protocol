import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getAuthedDbUser } from "@/lib/auth-user";
import { parseJsonObject } from "@/lib/api-helpers";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";
import {
  firstPartyCorsHeaders,
  firstPartyCorsPreflight,
  withFirstPartyCors,
} from "@/lib/protocol/cors";

const VALID_DESTINATIONS = new Set(["comment_earnings", "reputation", "tip_jar"]);

export async function OPTIONS(req: NextRequest) {
  return firstPartyCorsPreflight(req);
}

export async function PUT(req: NextRequest) {
  const origin = req.headers.get("origin");
  const corsHeaders = firstPartyCorsHeaders(origin);

  const rl = await checkRateLimit(`wallet-tip-dest:${getClientIp(req)}`, 20, 60);
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds, corsHeaders);
  }

  const user = await getAuthedDbUser(req.headers.get("authorization"));
  if (!user) {
    return withFirstPartyCors(NextResponse.json({ error: "Unauthorized" }, { status: 401 }), origin);
  }

  const body = await parseJsonObject(req);
  if (!body) {
    return withFirstPartyCors(NextResponse.json({ error: "Invalid JSON body." }, { status: 400 }), origin);
  }

  const dest =
    typeof body.tipDestination === "string" ? body.tipDestination.trim().toLowerCase() : "";
  if (!VALID_DESTINATIONS.has(dest)) {
    return withFirstPartyCors(
      NextResponse.json(
        { error: "tipDestination must be 'comment_earnings', 'reputation', or 'tip_jar'." },
        { status: 400 }
      ),
      origin
    );
  }

  const updated = await prisma.user.update({
    where: { id: user.id },
    data: { tipDestination: dest },
    select: { tipDestination: true },
  });

  return withFirstPartyCors(
    NextResponse.json({ ok: true, tipDestination: updated.tipDestination }),
    origin
  );
}
