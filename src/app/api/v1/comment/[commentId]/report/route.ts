import { NextRequest, NextResponse } from "next/server";
import { getAuthedDbUser } from "@/lib/auth-user";
import { v1CorsHeaders, v1CorsPreflight, withV1Cors } from "@/lib/protocol/cors";
import { reportProtocolComment } from "@/lib/protocol/service";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";

export async function OPTIONS(req: NextRequest) {
  return v1CorsPreflight(req);
}

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ commentId: string }> },
) {
  const origin = req.headers.get("origin");
  const rl = await checkRateLimit(`v1:comment:report:${getClientIp(req)}`, 20, 60);
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds, v1CorsHeaders(origin));
  }

  const { commentId } = await context.params;

  const authed = await getAuthedDbUser(req.headers.get("authorization"));
  if (!authed) {
    return withV1Cors(NextResponse.json({ error: "Unauthorized" }, { status: 401 }), origin);
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return withV1Cors(NextResponse.json({ error: "Invalid JSON" }, { status: 400 }), origin);
  }

  const rawReason =
    typeof body === "object" && body !== null
      ? (body as { reasonCode?: unknown }).reasonCode
      : undefined;
  const reasonCode = rawReason === undefined ? 0 : rawReason;

  if (
    typeof reasonCode !== "number" ||
    !Number.isInteger(reasonCode) ||
    reasonCode < 0 ||
    reasonCode > 20
  ) {
    return withV1Cors(
      NextResponse.json({ error: "reasonCode must be an integer between 0 and 20" }, { status: 400 }),
      origin,
    );
  }

  try {
    await reportProtocolComment(commentId, authed.id, reasonCode);
    return withV1Cors(NextResponse.json({ ok: true }), origin);
  } catch (err) {
    if (err instanceof Error && err.message === "Comment not found") {
      return withV1Cors(NextResponse.json({ error: "Comment not found" }, { status: 404 }), origin);
    }
    return withV1Cors(NextResponse.json({ error: "Report failed" }, { status: 500 }), origin);
  }
}
