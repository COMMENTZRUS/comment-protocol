import { NextResponse } from "next/server";
import {
  cronAuthFailureResponse,
  cronNotConfiguredResponse,
  getCronSecrets,
  verifyCronBearer,
} from "@/lib/cron-auth";
import { getUtcEpochDate } from "@/lib/prize-pools/config";
import { distributeAllEligiblePools } from "@/lib/prize-pools/service";
import {
  ensureReputationSnapshotForEpoch,
  type ReputationSnapshotSummary,
} from "@/lib/protocol/reputation-snapshot";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const secrets = getCronSecrets();
  if (secrets.length === 0) {
    return cronNotConfiguredResponse();
  }
  if (!verifyCronBearer(req.headers.get("authorization"))) {
    return cronAuthFailureResponse();
  }

  const epochDate = getUtcEpochDate();

  // Ensure the daily on-chain Reputation Snapshot exists BEFORE settling pools.
  // Strictly fail-open so a transient snapshot/IPFS issue can never stall daily USDC payouts.
  let reputationSnapshot: ReputationSnapshotSummary | null = null;
  try {
    reputationSnapshot = await ensureReputationSnapshotForEpoch(epochDate);
  } catch (err) {
    console.warn(
      "[cron/distribute-pools] reputation snapshot failed (continuing fail-open):",
      err instanceof Error ? err.message : String(err),
    );
  }

  const results = await distributeAllEligiblePools(epochDate);
  const distributed = results.filter((r) => r.status === "distributed");
  const totalMicroUsdc = distributed.reduce(
    (sum, r) => sum + BigInt(r.distributedMicroUsdc),
    BigInt(0)
  );

  // Redundant 08:00 UTC (3:00 AM EST) trigger for TopNews-API legacy Solana prize pools so
  // daily distributions never rely solely on Railway's in-process setInterval timer.
  let topNewsCron: {
    triggered: boolean;
    ok: boolean;
    status?: number;
    error?: string;
  } = { triggered: false, ok: false };
  const topNewsCronSecret = (process.env.TOPNEWS_CRON_SECRET || "").trim();
  if (topNewsCronSecret.length >= 24) {
    const topNewsBase = (
      process.env.TOPNEWS_API_URL || "https://topnews-api-production.up.railway.app"
    )
      .trim()
      .replace(/\/+$/, "");
    try {
      const res = await fetch(`${topNewsBase}/pools/cron/distribute`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${topNewsCronSecret}`,
          "Content-Type": "application/json",
        },
        signal: AbortSignal.timeout(25_000),
      });
      topNewsCron = { triggered: true, ok: res.ok, status: res.status };
      if (!res.ok) {
        console.warn(
          `[cron/distribute-pools] TopNews-API cron trigger returned HTTP ${res.status}`,
        );
      }
    } catch (err) {
      topNewsCron = {
        triggered: true,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
      console.warn(
        "[cron/distribute-pools] TopNews-API cron trigger failed (fail-open):",
        topNewsCron.error,
      );
    }
  }

  return NextResponse.json({
    ok: true,
    epochDate,
    reputationSnapshot,
    poolsChecked: results.length,
    poolsDistributed: distributed.length,
    totalDistributedMicroUsdc: totalMicroUsdc.toString(),
    results,
    topNewsCron,
  });
}

export const POST = GET;
