import { NextRequest, NextResponse } from "next/server";
import { withV1Cors, v1CorsHeaders } from "@/lib/protocol/cors";
import { getThreadGate, upsertThreadGate } from "@/lib/protocol/thread-gate";
import { requireProtocolAdmin } from "@/lib/protocol/admin-auth";
import { isValidSolanaPubkey } from "@/lib/protocol/signature";

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: v1CorsHeaders(null) });
}

export async function GET(req: NextRequest) {
  const origin = req.headers.get("origin");
  const appId = req.nextUrl.searchParams.get("appId")?.trim() ?? "topnews";
  const targetHash = req.nextUrl.searchParams.get("targetHash")?.trim();

  if (!targetHash || !/^[a-f0-9]{64}$/.test(targetHash)) {
    return withV1Cors(NextResponse.json({ error: "Invalid targetHash" }, { status: 400 }), origin);
  }

  const gate = await getThreadGate(appId, targetHash);
  return withV1Cors(
    NextResponse.json({
      appId,
      targetHash,
      gate: gate
        ? {
            minHumanityTier: gate.minHumanityTier,
            minReputation: gate.minReputation,
            requiredTokenMint: gate.requiredTokenMint,
            minTokenBalance: gate.minTokenBalance?.toString() ?? null,
            enabled: gate.enabled,
          }
        : null,
    }),
    origin,
  );
}

/** Admin — configure reputation/token gates (latent, no mod UI). */
export async function POST(req: NextRequest) {
  const origin = req.headers.get("origin");
  const admin = await requireProtocolAdmin(req.headers.get("authorization"));
  if (!admin) {
    return withV1Cors(NextResponse.json({ error: "Forbidden" }, { status: 403 }), origin);
  }

  const body = (await req.json().catch(() => null)) as {
    appId?: string;
    targetHash?: string;
    minHumanityTier?: number;
    minReputation?: number;
    requiredTokenMint?: string | null;
    minTokenBalance?: string | null;
    enabled?: boolean;
  } | null;

  const appId = body?.appId?.trim() ?? "topnews";
  const targetHash = body?.targetHash?.trim();
  if (!targetHash || !/^[a-f0-9]{64}$/.test(targetHash)) {
    return withV1Cors(NextResponse.json({ error: "Invalid targetHash" }, { status: 400 }), origin);
  }

  if (body?.requiredTokenMint && !isValidSolanaPubkey(body.requiredTokenMint)) {
    return withV1Cors(NextResponse.json({ error: "Invalid token mint" }, { status: 400 }), origin);
  }

  const gate = await upsertThreadGate({
    appId,
    targetHash,
    minHumanityTier: body?.minHumanityTier ?? 0,
    minReputation: body?.minReputation ?? 0,
    requiredTokenMint: body?.requiredTokenMint ?? null,
    minTokenBalance: body?.minTokenBalance ? BigInt(body.minTokenBalance) : null,
    enabled: body?.enabled ?? true,
  });

  return withV1Cors(
    NextResponse.json({
      gate: {
        ...gate,
        minTokenBalance: gate.minTokenBalance?.toString() ?? null,
      },
    }),
    origin,
  );
}
