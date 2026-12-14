import { NextResponse } from "next/server";
import {
  cronAuthFailureResponse,
  cronNotConfiguredResponse,
  getCronSecrets,
  verifyCronBearer,
} from "@/lib/cron-auth";
import { getUtcEpochDate } from "@/lib/prize-pools/config";
import { distributeAllEligiblePools } from "@/lib/prize-pools/service";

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
  const results = await distributeAllEligiblePools(epochDate);
  const distributed = results.filter((r) => r.status === "distributed");
  const totalMicroUsdc = distributed.reduce(
    (sum, r) => sum + BigInt(r.distributedMicroUsdc),
    BigInt(0)
  );

  return NextResponse.json({
    ok: true,
    epochDate,
    poolsChecked: results.length,
    poolsDistributed: distributed.length,
    totalDistributedMicroUsdc: totalMicroUsdc.toString(),
    results,
  });
}

export const POST = GET;
