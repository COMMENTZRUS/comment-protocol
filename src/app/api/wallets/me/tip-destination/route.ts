import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getAuthedDbUser } from "@/lib/auth-user";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";

const VALID_DESTINATIONS = new Set(["comment_earnings", "reputation", "tip_jar"]);

export async function PUT(req: NextRequest) {
  const rl = await checkRateLimit(`wallet-tip-dest:${getClientIp(req)}`, 20, 60);
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds);
  }

  const user = await getAuthedDbUser(req.headers.get("authorization"));
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let body: { tipDestination?: unknown };
  try {
    body = (await req.json()) as { tipDestination?: unknown };
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }

  const dest =
    typeof body.tipDestination === "string" ? body.tipDestination.trim().toLowerCase() : "";
  if (!VALID_DESTINATIONS.has(dest)) {
    return NextResponse.json(
      { error: "tipDestination must be 'comment_earnings', 'reputation', or 'tip_jar'." },
      { status: 400 }
    );
  }

  const updated = await prisma.user.update({
    where: { id: user.id },
    data: { tipDestination: dest },
    select: { tipDestination: true },
  });

  return NextResponse.json({ ok: true, tipDestination: updated.tipDestination });
}
