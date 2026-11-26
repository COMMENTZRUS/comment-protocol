import { createHash, timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { getUtcEpochDate } from "@/lib/prize-pools/config";
import { distributeAllEligiblePools } from "@/lib/prize-pools/service";

/**
 * Dedicated prize-pool cron secrets (PRIZE_POOL_CRON_SECRET or Vercel CRON_SECRET).
 * Deliberately excludes COMMITTER_CRON_SECRET for least-privilege isolation (PB-16).
 */
function getPoolCronSecrets(): string[] {
  return [process.env.PRIZE_POOL_CRON_SECRET, process.env.CRON_SECRET]
    .map((s) => s?.trim())
    .filter((s): s is string => Boolean(s));
}

function sha256Digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function verifyPoolCronBearer(authHeader: string | null, secrets: string[]): boolean {
  if (secrets.length === 0 || !authHeader) return false;
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  const token = match?.[1]?.trim();
  if (!token) return false;

  const tokenDigest = sha256Digest(token);
  let matched = false;
  for (const secret of secrets) {
    if (timingSafeEqual(tokenDigest, sha256Digest(secret))) {
      matched = true;
    }
  }
  return matched;
}

export async function GET(req: Request) {
  const secrets = getPoolCronSecrets();
  if (secrets.length === 0) {
    return NextResponse.json(
      { error: "Cron secret not configured." },
      { status: 503 }
    );
  }
  if (!verifyPoolCronBearer(req.headers.get("authorization"), secrets)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const epochDate = getUtcEpochDate();
    const results = await distributeAllEligiblePools(epochDate);
    const distributed = results.filter((r) => r.status === "distributed");
    const failed = results.filter((r) => r.status === "failed");
    const totalMicroUsdc = distributed.reduce(
      (sum, r) => sum + BigInt(r.distributedMicroUsdc),
      BigInt(0)
    );

    return NextResponse.json({
      ok: failed.length === 0,
      epochDate,
      poolsChecked: results.length,
      poolsDistributed: distributed.length,
      poolsFailed: failed.length,
      totalDistributedMicroUsdc: totalMicroUsdc.toString(),
      results,
    });
  } catch (err) {
    console.error("[api/cron/distribute-pools] unhandled error:", err);
    return NextResponse.json(
      { error: "Pool distribution run encountered an internal error." },
      { status: 500 }
    );
  }
}

export const POST = GET;
