import { NextRequest, NextResponse } from "next/server";
import { withV1Cors, v1CorsHeaders } from "@/lib/protocol/cors";
import { getThreadGate, upsertThreadGate } from "@/lib/protocol/thread-gate";
import { requireProtocolAdmin } from "@/lib/protocol/admin-auth";
import { isValidSolanaPubkey } from "@/lib/protocol/signature";

export async function OPTIONS(req: NextRequest) {
  return new NextResponse(null, { status: 204, headers: v1CorsHeaders(req.headers.get("origin")) });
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
    minTokenBalance?: string | number | null;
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

  const minHumanityTier = body?.minHumanityTier ?? 0;
  if (
    typeof minHumanityTier !== "number" ||
    !Number.isFinite(minHumanityTier) ||
    !Number.isInteger(minHumanityTier) ||
    minHumanityTier < 0
  ) {
    return withV1Cors(
      NextResponse.json({ error: "minHumanityTier must be a non-negative integer" }, { status: 400 }),
      origin,
    );
  }

  const minReputation = body?.minReputation ?? 0;
  if (
    typeof minReputation !== "number" ||
    !Number.isFinite(minReputation) ||
    !Number.isInteger(minReputation) ||
    minReputation < 0
  ) {
    return withV1Cors(
      NextResponse.json({ error: "minReputation must be a non-negative integer" }, { status: 400 }),
      origin,
    );
  }

  let minTokenBalance: bigint | null = null;
  if (
    body?.minTokenBalance !== undefined &&
    body.minTokenBalance !== null &&
    body.minTokenBalance !== ""
  ) {
    if (typeof body.minTokenBalance !== "string" && typeof body.minTokenBalance !== "number") {
      return withV1Cors(
        NextResponse.json({ error: "Invalid minTokenBalance" }, { status: 400 }),
        origin,
      );
    }
    try {
      const raw =
        typeof body.minTokenBalance === "string"
          ? body.minTokenBalance.trim()
          : body.minTokenBalance;
      minTokenBalance = BigInt(raw);
    } catch {
      return withV1Cors(
        NextResponse.json({ error: "Invalid minTokenBalance" }, { status: 400 }),
        origin,
      );
    }
    if (minTokenBalance < BigInt(0)) {
      return withV1Cors(
        NextResponse.json({ error: "minTokenBalance must be non-negative" }, { status: 400 }),
        origin,
      );
    }
  }

  const gate = await upsertThreadGate({
    appId,
    targetHash,
    minHumanityTier,
    minReputation,
    requiredTokenMint: body?.requiredTokenMint ?? null,
    minTokenBalance,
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
