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
export const maxDuration = 300;

export async function GET(req: Request) {
  const secrets = getCronSecrets();
  if (secrets.length === 0) {
    return cronNotConfiguredResponse();
  }
  if (!verifyCronBearer(req.headers.get("authorization"))) {
    return cronAuthFailureResponse();
  }

  const epochDate = getUtcEpochDate();

  const topNewsBase = (
    process.env.TOPNEWS_API_URL || "https://topnews-api-production.up.railway.app"
  )
    .trim()
    .replace(/\/+$/, "");
  const topNewsCronSecret = (process.env.TOPNEWS_CRON_SECRET || "").trim();
  const topNewsSyncSecret =
    topNewsCronSecret.length >= 24
      ? topNewsCronSecret
      : (process.env.L2_RANKING_SYNC_SECRET || "").trim();

  // H-6: Pull final closed-epoch TopNews board rankings into L1 BEFORE settling pools
  // so L1 `board` pools never settle against stale rankings missing the final minutes of the epoch.
  let topNewsPreSync: {
    triggered: boolean;
    ok: boolean;
    status?: number;
    error?: string;
  } = { triggered: false, ok: false };
  if (topNewsSyncSecret.length >= 24) {
    try {
      const syncRes = await fetch(
        `${topNewsBase}/pools/cron/sync-l1?epochDate=${encodeURIComponent(epochDate)}`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${topNewsSyncSecret}`,
            "Content-Type": "application/json",
          },
          signal: AbortSignal.timeout(60_000),
        }
      );
      topNewsPreSync = { triggered: true, ok: syncRes.ok, status: syncRes.status };
      if (!syncRes.ok) {
        console.warn(
          `[cron/distribute-pools] TopNews-API pre-sync /pools/cron/sync-l1 returned HTTP ${syncRes.status}`,
        );
      }
    } catch (err) {
      topNewsPreSync = {
        triggered: true,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
      console.warn(
        "[cron/distribute-pools] TopNews-API pre-sync failed (continuing fail-open):",
        topNewsPreSync.error,
      );
    }
  }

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

  // Redundant post-settlement trigger for TopNews-API legacy Solana prize pools so
  // daily distributions never rely solely on Railway's in-process setInterval timer.
  let topNewsCron: {
    triggered: boolean;
    ok: boolean;
    status?: number;
    error?: string;
  } = { triggered: false, ok: false };
  if (topNewsCronSecret.length >= 24) {
    try {
      const res = await fetch(`${topNewsBase}/pools/cron/distribute`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${topNewsCronSecret}`,
          "Content-Type": "application/json",
        },
        signal: AbortSignal.timeout(90_000),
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
    topNewsPreSync,
    reputationSnapshot,
    poolsChecked: results.length,
    poolsDistributed: distributed.length,
    totalDistributedMicroUsdc: totalMicroUsdc.toString(),
    results,
    topNewsCron,
  });
}

export const POST = GET;
