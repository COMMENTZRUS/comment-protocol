import { after, NextResponse } from "next/server";
import {
  cronAuthFailureResponse,
  cronNotConfiguredResponse,
  getCronSecrets,
  verifyCronBearer,
} from "@/lib/cron-auth";
import { getUtcEpochDate } from "@/lib/prize-pools/config";
import {
  DEFAULT_DISTRIBUTE_BATCH_SIZE,
  DEFAULT_DISTRIBUTE_TIME_BUDGET_MS,
  distributeAllEligiblePools,
  MAX_DISTRIBUTE_BATCH_SIZE,
  reconcileFailedPoolDistributions,
  reconcilePendingWithdrawals,
} from "@/lib/prize-pools/service";
import { epochDateToYyyymmdd } from "@/lib/protocol/reputation-leaf";
import {
  ensureReputationSnapshotForEpoch,
  type ReputationSnapshotSummary,
} from "@/lib/protocol/reputation-snapshot";
import { redactRpcError } from "@/lib/protocol/rpc";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

const MIN_CRON_TIME_BUDGET_MS = 5_000;
const MAX_CRON_TIME_BUDGET_MS = 240_000;
const MAX_SELF_CHAIN_HOPS = 25;
const SELF_CHAIN_DISPATCH_TIMEOUT_MS = 15_000;

function parseBoundedInt(
  raw: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  if (raw === null || raw === undefined || raw === "") return fallback;
  const n = typeof raw === "number" ? raw : Number(String(raw).trim());
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

function parseOptionalBool(raw: unknown): boolean | null {
  if (typeof raw === "boolean") return raw;
  if (typeof raw !== "string") return null;
  const norm = raw.trim().toLowerCase();
  if (norm === "1" || norm === "true") return true;
  if (norm === "0" || norm === "false") return false;
  return null;
}

function resolveTrustedSelfChainOrigin(reqUrl: string): string | null {
  const candidates = [
    process.env.NEXT_PUBLIC_SITE_URL?.trim(),
    process.env.VERCEL_URL?.trim()
      ? `https://${process.env.VERCEL_URL.trim().replace(/^https?:\/\//i, "")}`
      : null,
    reqUrl,
  ];
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol === "https:") {
        return parsed.origin;
      }
      if (
        parsed.protocol === "http:" &&
        (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1")
      ) {
        return parsed.origin;
      }
    } catch {
      continue;
    }
  }
  return null;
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
  let bodyParams: Record<string, unknown> | null = null;
  if (req.method === "POST") {
    try {
      const text = await req.text();
      if (text.trim()) {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          bodyParams = parsed as Record<string, unknown>;
        }
      }
    } catch {
      // Ignore empty/non-JSON POST bodies so zero-arg Vercel Cron POST works cleanly.
    }
  }

  const rawEpoch =
    url.searchParams.get("epochDate")?.trim() ||
    (typeof bodyParams?.epochDate === "string" ? bodyParams.epochDate.trim() : "");
  let epochDate: string;
  if (rawEpoch) {
    try {
      epochDateToYyyymmdd(rawEpoch);
      epochDate = rawEpoch;
    } catch {
      return NextResponse.json(
        { ok: false, error: "Invalid epochDate parameter (expected YYYY-MM-DD)" },
        { status: 400 },
      );
    }
  } else {
    epochDate = getUtcEpochDate();
  }

  const rawCursor =
    url.searchParams.get("cursor")?.trim() ||
    url.searchParams.get("cursorPoolId")?.trim() ||
    (typeof bodyParams?.cursor === "string" ? bodyParams.cursor.trim() : "") ||
    (typeof bodyParams?.cursorPoolId === "string"
      ? bodyParams.cursorPoolId.trim()
      : "");
  const cursorPoolId = rawCursor && rawCursor.length <= 128 ? rawCursor : null;

  const batchSize = parseBoundedInt(
    url.searchParams.get("batchSize") ?? bodyParams?.batchSize,
    DEFAULT_DISTRIBUTE_BATCH_SIZE,
    1,
    MAX_DISTRIBUTE_BATCH_SIZE,
  );
  const requestedTimeBudgetMs = parseBoundedInt(
    url.searchParams.get("timeBudgetMs") ?? bodyParams?.timeBudgetMs,
    DEFAULT_DISTRIBUTE_TIME_BUDGET_MS,
    MIN_CRON_TIME_BUDGET_MS,
    MAX_CRON_TIME_BUDGET_MS,
  );
  const hop = parseBoundedInt(
    url.searchParams.get("hop") ?? bodyParams?.hop,
    0,
    0,
    MAX_SELF_CHAIN_HOPS,
  );
  const explicitChain =
    parseOptionalBool(url.searchParams.get("chain")) ??
    parseOptionalBool(bodyParams?.chain);
  const isVercelRuntime = process.env.VERCEL === "1";
  const allowSelfChain = explicitChain ?? isVercelRuntime;
  const isFirstBatch = cursorPoolId === null;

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
  // (only on the first batch so resumed cursor batches don't repeat the 60s sync).
  let topNewsPreSync: {
    triggered: boolean;
    ok: boolean;
    status?: number;
    error?: string;
    skippedOnResumedBatch?: boolean;
  } = isFirstBatch
    ? { triggered: false, ok: false }
    : { triggered: false, ok: true, skippedOnResumedBatch: true };
  if (isFirstBatch && topNewsSyncSecret.length >= 24) {
    try {
      const syncRes = await fetch(
        `${topNewsBase}/pools/cron/sync-l1?epochDate=${encodeURIComponent(epochDate)}`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${topNewsSyncSecret}`,
            "Content-Type": "application/json",
          },
          redirect: "error",
          signal: AbortSignal.timeout(60_000),
        },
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
        error: redactRpcError(err),
      };
      console.warn(
        "[cron/distribute-pools] TopNews-API pre-sync failed (continuing fail-open):",
        topNewsPreSync.error,
      );
    }
  }

  // Ensure the daily on-chain Reputation Snapshot exists BEFORE settling pools (first batch only).
  // Strictly fail-open so a transient snapshot/IPFS issue can never stall daily USDC payouts.
  let reputationSnapshot: ReputationSnapshotSummary | null = null;
  if (isFirstBatch) {
    try {
      reputationSnapshot = await ensureReputationSnapshotForEpoch(epochDate);
    } catch (err) {
      console.warn(
        "[cron/distribute-pools] reputation snapshot failed (continuing fail-open):",
        redactRpcError(err),
      );
    }
  }

  // Account for pre-sync/snapshot wall time so total invocation never approaches maxDuration (300s).
  const preElapsedMs = Date.now() - startedAt;
  const effectiveTimeBudgetMs = Math.max(
    10_000,
    requestedTimeBudgetMs - preElapsedMs,
  );

  const batch = await distributeAllEligiblePools({
    epochDate,
    cursorPoolId,
    batchSize,
    timeBudgetMs: effectiveTimeBudgetMs,
  });

  // C-V4-01 & H-V4-21: Run post-settlement reconciliations and TopNews legacy cron
  // on the final batch (when `hasMore === false`), keeping intermediate batches fast.
  let withdrawalReconciliation:
    | Awaited<ReturnType<typeof reconcilePendingWithdrawals>>
    | { error: string }
    | { deferred: true } = batch.hasMore ? { deferred: true } : { error: "not_run" };
  let failedSyncReconciliation:
    | Awaited<ReturnType<typeof reconcileFailedPoolDistributions>>
    | { error: string }
    | { deferred: true } = batch.hasMore ? { deferred: true } : { error: "not_run" };
  let topNewsCron: {
    triggered: boolean;
    ok: boolean;
    status?: number;
    error?: string;
    deferred?: boolean;
  } = batch.hasMore
    ? { triggered: false, ok: false, deferred: true }
    : { triggered: false, ok: false };

  if (!batch.hasMore) {
    try {
      withdrawalReconciliation = await reconcilePendingWithdrawals();
    } catch (err) {
      const safeErr = redactRpcError(err);
      withdrawalReconciliation = { error: safeErr };
      console.warn(
        "[cron/distribute-pools] reconcilePendingWithdrawals failed (fail-open):",
        safeErr,
      );
    }

    try {
      failedSyncReconciliation = await reconcileFailedPoolDistributions();
    } catch (err) {
      const safeErr = redactRpcError(err);
      failedSyncReconciliation = { error: safeErr };
      console.warn(
        "[cron/distribute-pools] reconcileFailedPoolDistributions failed (fail-open):",
        safeErr,
      );
    }

    // Redundant post-settlement trigger for TopNews-API legacy Solana prize pools so
    // daily distributions never rely solely on Railway's in-process setInterval timer.
    if (topNewsCronSecret.length >= 24) {
      try {
        const res = await fetch(`${topNewsBase}/pools/cron/distribute`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${topNewsCronSecret}`,
            "Content-Type": "application/json",
          },
          redirect: "error",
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
          error: redactRpcError(err),
        };
        console.warn(
          "[cron/distribute-pools] TopNews-API cron trigger failed (fail-open):",
          topNewsCron.error,
        );
      }
    }
  }

  // Safe optional self-chaining in Vercel when more pending pools remain:
  // requires cursor progress + strict hop cap + trusted origin, dispatched via `after()`.
  let selfChained = false;
  if (
    allowSelfChain &&
    batch.hasMore &&
    batch.nextCursorPoolId &&
    batch.nextCursorPoolId !== cursorPoolId &&
    hop < MAX_SELF_CHAIN_HOPS
  ) {
    const trustedOrigin = resolveTrustedSelfChainOrigin(req.url);
    if (trustedOrigin) {
      const nextUrl = new URL("/api/cron/distribute-pools", trustedOrigin);
      nextUrl.searchParams.set("epochDate", epochDate);
      nextUrl.searchParams.set("cursor", batch.nextCursorPoolId);
      nextUrl.searchParams.set("batchSize", String(batchSize));
      nextUrl.searchParams.set("timeBudgetMs", String(requestedTimeBudgetMs));
      nextUrl.searchParams.set("hop", String(hop + 1));
      nextUrl.searchParams.set("chain", "1");
      const bearerSecret = secrets[0];

      selfChained = true;
      after(async () => {
        try {
          const res = await fetch(nextUrl.toString(), {
            method: "POST",
            headers: {
              Authorization: `Bearer ${bearerSecret}`,
              "Content-Type": "application/json",
            },
            redirect: "error",
            signal: AbortSignal.timeout(SELF_CHAIN_DISPATCH_TIMEOUT_MS),
          });
          if (!res.ok) {
            console.warn(
              `[cron/distribute-pools] self-chain hop ${hop + 1} returned HTTP ${res.status}`,
            );
          }
        } catch (err) {
          const isTimeout =
            err instanceof Error &&
            (err.name === "AbortError" || err.name === "TimeoutError");
          if (!isTimeout) {
            console.warn(
              `[cron/distribute-pools] self-chain hop ${hop + 1} dispatch error:`,
              redactRpcError(err),
            );
          }
        }
      });
    }
  }

  return NextResponse.json({
    ok: true,
    epochDate,
    topNewsPreSync,
    reputationSnapshot,
    poolsChecked: batch.results.length,
    poolsDistributed: batch.distributedCount,
    totalDistributedMicroUsdc: batch.totalDistributedMicroUsdc,
    processedCount: batch.processedCount,
    remainingCount: batch.remainingCount,
    hasMore: batch.hasMore,
    cursorPoolId,
    nextCursorPoolId: batch.nextCursorPoolId,
    timedOutBudget: batch.timedOutBudget,
    batchSize,
    timeBudgetMs: effectiveTimeBudgetMs,
    elapsedMs: Date.now() - startedAt,
    hop,
    selfChained,
    results: batch.results,
    withdrawalReconciliation,
    failedSyncReconciliation,
    topNewsCron,
  });
}

export const POST = GET;
