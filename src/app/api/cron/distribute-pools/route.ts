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

  return NextResponse.json({
    ok: true,
    epochDate,
    reputationSnapshot,
    poolsChecked: results.length,
    poolsDistributed: distributed.length,
    totalDistributedMicroUsdc: totalMicroUsdc.toString(),
    results,
  });
}

export const POST = GET;
