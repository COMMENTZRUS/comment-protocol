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
  MIN_POOL_LOOP_REMAINING_MS,
  reconcileFailedPoolDistributions,
  reconcilePendingWithdrawals,
  type DistributeAllEligiblePoolsResult,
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
const INVOCATION_HARD_STOP_MS = 285_000;
const POST_SETTLEMENT_MIN_WINDOW_MS = 45_000;
const MAX_TOPNEWS_POST_CRON_TIMEOUT_MS = 60_000;
const MAX_SELF_CHAIN_HOPS = 25;
// M-14: Match the downstream hop's full 285s hard-stop budget so healthy chained hops
// (which buffer Next.js JSON responses until completion) are never aborted prematurely at 25s.
const SELF_CHAIN_DISPATCH_TIMEOUT_MS = INVOCATION_HARD_STOP_MS;
const DEFAULT_CRON_ALLOWED_HOSTS = new Set([
  "commentprotocol.com",
  "www.commentprotocol.com",
]);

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

function getAllowedCronHosts(): Set<string> {
  const hosts = new Set<string>(DEFAULT_CRON_ALLOWED_HOSTS);
  const extra = (process.env.CRON_ALLOWED_HOSTS ?? "")
    .split(",")
    .map((h) => h.trim().toLowerCase().replace(/\.+$/, ""))
    .filter(Boolean);
  for (const h of extra) {
    hosts.add(h);
  }
  return hosts;
}

/**
 * H-10: Resolves a strictly allowlisted self-chaining origin from trusted server env vars
 * (`CRON_BASE_URL`, `NEXT_PUBLIC_SITE_URL`, `VERCEL_PROJECT_PRODUCTION_URL`).
 * Never trusts request `Host`/`X-Forwarded-Host` (`req.url`) and fails closed (`null`)
 * when no allowlisted origin is configured, preventing SSRF & `CRON_SECRET` exfiltration.
 */
function resolveTrustedSelfChainOrigin(): string | null {
  const allowedHosts = getAllowedCronHosts();
  const isProd = process.env.NODE_ENV === "production";
  const rawProdUrl = process.env.VERCEL_PROJECT_PRODUCTION_URL?.trim();
  const candidates = [
    process.env.CRON_BASE_URL?.trim() || null,
    process.env.NEXT_PUBLIC_SITE_URL?.trim() || null,
    rawProdUrl
      ? /^https?:\/\//i.test(rawProdUrl)
        ? rawProdUrl
        : `https://${rawProdUrl}`
      : null,
  ];

  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      const parsed = new URL(candidate);
      if (parsed.username || parsed.password) continue;
      const host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
      if (parsed.protocol === "https:" && allowedHosts.has(host)) {
        return parsed.origin;
      }
      if (
        !isProd &&
        parsed.protocol === "http:" &&
        (host === "localhost" || host === "127.0.0.1")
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
  const skipPreSync =
    (parseOptionalBool(url.searchParams.get("skipPreSync")) ??
      parseOptionalBool(bodyParams?.skipPreSync)) === true;
  const postOnly =
    (parseOptionalBool(url.searchParams.get("postOnly")) ??
      parseOptionalBool(bodyParams?.postOnly)) === true;

  const isVercelRuntime = process.env.VERCEL === "1";
  const allowSelfChain = explicitChain ?? isVercelRuntime;
  const isFirstBatch = cursorPoolId === null && !skipPreSync && !postOnly;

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
  // (only on the first batch so resumed/chained batches don't repeat the 60s sync).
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

  // H-11: Compute true remaining wall-time from `240_000 - preElapsedMs` (never clamping up
  // to 10s when pre-sync burned the budget, and never exceeding 300s `maxDuration`).
  const preElapsedMs = Date.now() - startedAt;
  const remainingWallMs = Math.max(0, MAX_CRON_TIME_BUDGET_MS - preElapsedMs);
  const effectiveTimeBudgetMs = Math.min(requestedTimeBudgetMs, remainingWallMs);

  let preSyncBudgetExhausted = false;
  let batch: DistributeAllEligiblePoolsResult;

  if (postOnly) {
    batch = {
      epochDate,
      results: [],
      processedCount: 0,
      distributedCount: 0,
      skippedCount: 0,
      errorCount: 0,
      totalDistributedMicroUsdc: "0",
      remainingCount: 0,
      hasMore: false,
      nextCursorPoolId: null,
      timedOutBudget: false,
      elapsedMs: 0,
    };
  } else if (
    isFirstBatch &&
    effectiveTimeBudgetMs < MIN_POOL_LOOP_REMAINING_MS
  ) {
    // H-11: Batch 1 pre-sync burned budget before any pool could safely run;
    // chain the next hop with `skipPreSync=1` instead of dropping the epoch with 0 pools distributed.
    preSyncBudgetExhausted = true;
    console.warn(
      `[cron/distribute-pools] pre-sync exhausted batch-1 budget (preElapsedMs=${preElapsedMs}ms, remainingWallMs=${remainingWallMs}ms); deferring pools to next hop with skipPreSync=1`,
    );
    batch = {
      epochDate,
      results: [],
      processedCount: 0,
      distributedCount: 0,
      skippedCount: 0,
      errorCount: 0,
      totalDistributedMicroUsdc: "0",
      remainingCount: 1,
      hasMore: true,
      nextCursorPoolId: cursorPoolId,
      timedOutBudget: true,
      elapsedMs: 0,
    };
  } else {
    batch = await distributeAllEligiblePools({
      epochDate,
      cursorPoolId,
      batchSize,
      timeBudgetMs: effectiveTimeBudgetMs,
    });
  }

  // H-11: Run post-settlement reconciliations and TopNews legacy cron when `hasMore === false`
  // (or on a dedicated `postOnly=1` final hop when time is tight so post-settlement cannot overrun 300s).
  const remainingForPostMs = INVOCATION_HARD_STOP_MS - (Date.now() - startedAt);
  const deferPostSettlementToDedicatedHop =
    !postOnly &&
    !batch.hasMore &&
    remainingForPostMs < POST_SETTLEMENT_MIN_WINDOW_MS &&
    allowSelfChain &&
    hop < MAX_SELF_CHAIN_HOPS;

  let withdrawalReconciliation:
    | Awaited<ReturnType<typeof reconcilePendingWithdrawals>>
    | { error: string }
    | { deferred: true } =
    batch.hasMore || deferPostSettlementToDedicatedHop
      ? { deferred: true }
      : { error: "not_run" };
  let failedSyncReconciliation:
    | Awaited<ReturnType<typeof reconcileFailedPoolDistributions>>
    | { error: string }
    | { deferred: true } =
    batch.hasMore || deferPostSettlementToDedicatedHop
      ? { deferred: true }
      : { error: "not_run" };
  let topNewsCron: {
    triggered: boolean;
    ok: boolean;
    status?: number;
    error?: string;
    deferred?: boolean;
  } =
    batch.hasMore || deferPostSettlementToDedicatedHop
      ? { triggered: false, ok: false, deferred: true }
      : { triggered: false, ok: false };

  if (!batch.hasMore && !deferPostSettlementToDedicatedHop) {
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

    // Redundant post-settlement trigger for TopNews-API legacy Solana prize pools,
    // strictly bounded so it can never overrun Vercel's 300s maxDuration.
    if (topNewsCronSecret.length >= 24) {
      const topNewsTimeoutMs = Math.min(
        MAX_TOPNEWS_POST_CRON_TIMEOUT_MS,
        INVOCATION_HARD_STOP_MS - (Date.now() - startedAt),
      );
      if (topNewsTimeoutMs < 5_000) {
        topNewsCron = {
          triggered: false,
          ok: false,
          error: "skipped_insufficient_invocation_budget",
        };
        console.error(
          "[cron/distribute-pools] ALERT: skipped TopNews post-settlement trigger due to invocation wall-time budget",
          JSON.stringify({
            alert: "distribute_pools_post_settlement_budget_tight",
            epochDate,
            elapsedMs: Date.now() - startedAt,
          }),
        );
      } else {
        try {
          const res = await fetch(`${topNewsBase}/pools/cron/distribute`, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${topNewsCronSecret}`,
              "Content-Type": "application/json",
            },
            redirect: "error",
            signal: AbortSignal.timeout(topNewsTimeoutMs),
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
  }

  // H-10 & H-11: Safe optional self-chaining with explicit host allowlist, skipPreSync
  // recovery when Batch 1 pre-sync burns budget, dedicated post-settlement hop when tight,
  // and explicit console.error alerts on hop-cap exhaustion or dispatch failures.
  const needsNextPoolHop =
    preSyncBudgetExhausted ||
    Boolean(batch.hasMore && batch.snapshotPersistingDeferred) ||
    Boolean(
      batch.hasMore &&
        batch.nextCursorPoolId &&
        batch.nextCursorPoolId !== cursorPoolId,
    );
  const needsChain = needsNextPoolHop || deferPostSettlementToDedicatedHop;

  let selfChained = false;
  if (needsChain && hop >= MAX_SELF_CHAIN_HOPS) {
    console.error(
      "[cron/distribute-pools] ALERT: self-chain hop cap exhausted with remaining work",
      JSON.stringify({
        alert: "distribute_pools_hop_cap_exhausted",
        epochDate,
        hop,
        maxHops: MAX_SELF_CHAIN_HOPS,
        cursorPoolId,
        nextCursorPoolId: batch.nextCursorPoolId,
        remainingCount: batch.remainingCount,
        deferPostSettlementToDedicatedHop,
      }),
    );
  } else if (allowSelfChain && needsChain) {
    const trustedOrigin = resolveTrustedSelfChainOrigin();
    if (!trustedOrigin) {
      console.error(
        "[cron/distribute-pools] ALERT: cannot self-chain — no allowlisted origin configured in CRON_BASE_URL / NEXT_PUBLIC_SITE_URL / VERCEL_PROJECT_PRODUCTION_URL",
        JSON.stringify({
          alert: "distribute_pools_untrusted_chain_origin",
          epochDate,
          hop,
          nextCursorPoolId: batch.nextCursorPoolId,
        }),
      );
    } else {
      const nextUrl = new URL("/api/cron/distribute-pools", trustedOrigin);
      nextUrl.searchParams.set("epochDate", epochDate);
      nextUrl.searchParams.set("batchSize", String(batchSize));
      nextUrl.searchParams.set("timeBudgetMs", String(requestedTimeBudgetMs));
      nextUrl.searchParams.set("hop", String(hop + 1));
      nextUrl.searchParams.set("chain", "1");
      nextUrl.searchParams.set("skipPreSync", "1");
      if (deferPostSettlementToDedicatedHop) {
        nextUrl.searchParams.set("postOnly", "1");
      } else if (batch.nextCursorPoolId) {
        nextUrl.searchParams.set("cursor", batch.nextCursorPoolId);
      }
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
          await res.body?.cancel().catch(() => {});
          if (!res.ok) {
            console.error(
              "[cron/distribute-pools] ALERT: self-chain hop returned non-2xx",
              JSON.stringify({
                alert: "distribute_pools_self_chain_http_error",
                epochDate,
                hop: hop + 1,
                status: res.status,
              }),
            );
          }
        } catch (err) {
          const isTimeout =
            err instanceof Error &&
            (err.name === "AbortError" || err.name === "TimeoutError");
          console.error(
            "[cron/distribute-pools] ALERT: self-chain hop dispatch failed",
            JSON.stringify({
              alert: "distribute_pools_self_chain_dispatch_error",
              epochDate,
              hop: hop + 1,
              isTimeout,
              timeoutMs: SELF_CHAIN_DISPATCH_TIMEOUT_MS,
              error: redactRpcError(err),
            }),
          );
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
    preSyncBudgetExhausted,
    postSettlementDeferred: deferPostSettlementToDedicatedHop,
    ...(batch.snapshotPersistingDeferred
      ? { snapshotPersistingDeferred: true }
      : {}),
    ...(batch.erroredPoolIds ? { erroredPoolIds: batch.erroredPoolIds } : {}),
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
