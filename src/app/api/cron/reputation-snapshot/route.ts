import { NextResponse } from "next/server";
import {
  cronAuthFailureResponse,
  cronNotConfiguredResponse,
  getCronSecrets,
  verifyCronBearer,
} from "@/lib/cron-auth";
import { getUtcEpochDate } from "@/lib/prize-pools/config";
import { epochDateToYyyymmdd } from "@/lib/protocol/reputation-leaf";
import {
  createAndAnchorReputationSnapshot,
  SnapshotInProgressError,
  SnapshotRootConflictError,
} from "@/lib/protocol/reputation-snapshot";
import { redactRpcError } from "@/lib/protocol/rpc";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * Resolves the target daily epoch date for the `55 7 * * *` (07:55 UTC) cron:
 * adds a 10-minute lookahead so firing at 07:55 UTC aligns with the 08:00 UTC
 * `distribute-pools` settlement epoch date (avoiding a 1-day off-by-one miss).
 */
function resolveDefaultSnapshotEpochDate(): string {
  return getUtcEpochDate(new Date(Date.now() + 10 * 60 * 1000));
}

export async function GET(req: Request) {
  const startedAt = Date.now();
  const secrets = getCronSecrets();
  if (secrets.length === 0) {
    return cronNotConfiguredResponse();
  }
  if (!verifyCronBearer(req.headers.get("authorization"))) {
    return cronAuthFailureResponse();
  }

  const url = new URL(req.url);
  let bodyParams: { epochDate?: unknown; force?: unknown } | null = null;
  if (req.method === "POST") {
    try {
      const text = await req.text();
      if (text.trim()) {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          bodyParams = parsed as { epochDate?: unknown; force?: unknown };
        }
      }
    } catch {
      // Ignore empty/non-JSON POST bodies so zero-arg Vercel Cron POST works cleanly.
    }
  }

  const rawEpoch =
    url.searchParams.get("epochDate")?.trim() ||
    (typeof bodyParams?.epochDate === "string" ? bodyParams.epochDate.trim() : "");
  const forceParam = (url.searchParams.get("force") ?? "").trim().toLowerCase();
  const force =
    forceParam === "1" ||
    forceParam === "true" ||
    bodyParams?.force === true ||
    bodyParams?.force === "1" ||
    bodyParams?.force === "true";

  let epochDate: string;
  if (rawEpoch) {
    try {
      epochDateToYyyymmdd(rawEpoch);
      epochDate = rawEpoch;
    } catch {
      return NextResponse.json(
        { error: "Invalid epochDate parameter (expected YYYY-MM-DD)" },
        { status: 400 },
      );
    }
  } else {
    epochDate = resolveDefaultSnapshotEpochDate();
  }

  try {
    const snapshot = await createAndAnchorReputationSnapshot(epochDate, { force });
    const anchored = snapshot.status === "anchored";
    const warning = anchored
      ? null
      : `Reputation snapshot for ${epochDate} finished with status "${snapshot.status}" (not anchored on-chain)`;
    if (!anchored && process.env.NODE_ENV === "production") {
      console.error(
        "[cron/reputation-snapshot] ALERT: reputation snapshot completed without on-chain anchor",
        JSON.stringify({
          alert: "reputation_snapshot_not_anchored",
          epochDate,
          snapshotId: snapshot.id,
          status: snapshot.status,
          leafCount: snapshot.leafCount,
          solanaTxSig: snapshot.solanaTxSig,
          onChainSnapshotPda: snapshot.onChainSnapshotPda,
        }),
      );
    }
    return NextResponse.json({
      ok: true,
      epochDate,
      force,
      anchored,
      ...(warning ? { warning } : {}),
      durationMs: Date.now() - startedAt,
      snapshot,
    });
  } catch (err) {
    const message = redactRpcError(err) || "Failed to anchor reputation snapshot";
    if (err instanceof SnapshotRootConflictError) {
      return NextResponse.json({ ok: false, error: message }, { status: 409 });
    }
    if (err instanceof SnapshotInProgressError) {
      return NextResponse.json(
        { ok: false, error: message },
        {
          status: 503,
          headers: { "Retry-After": String(err.retryAfterSeconds) },
        },
      );
    }
    console.error("[cron/reputation-snapshot] failed:", message);
    return NextResponse.json({ ok: false, error: message }, { status: 500 });
  }
}

export const POST = GET;
