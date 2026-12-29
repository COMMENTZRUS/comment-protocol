#!/usr/bin/env node
/**
 * Standalone Railway / VPS worker entrypoint for daily Prize Pool Distribution.
 *
 * Loops across `cursorPoolId` batches until `hasMore === false` with exponential backoff
 * on transient failures, avoiding Vercel's 300s serverless timeout even across hundreds
 * or thousands of funded prize pools.
 *
 * Usage (Direct mode — recommended on Railway/VPS with DATABASE_URL set):
 *   npx tsx scripts/worker-distribute-pools.mjs [--epoch-date=YYYY-MM-DD] [--batch-size=10]
 *   node --import tsx scripts/worker-distribute-pools.mjs [--batch-size=25] [--time-budget-ms=240000]
 *
 * Usage (HTTP mode — plain Node.js calling /api/cron/distribute-pools with chain=0):
 *   node scripts/worker-distribute-pools.mjs --mode=http --url=https://www.commentprotocol.com
 *
 * Exit codes:
 *   0 — All eligible pools processed (`hasMore === false`)
 *   1 — Fatal error, exhausted retries, stalled cursor, or max-batches exceeded
 *   2 — Invalid CLI arguments or missing required configuration
 *   4 — Completed all batches, but one or more individual pools errored (only when --fail-on-pool-error is set)
 */

import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

function unwrapModuleExports(mod) {
  if (mod && typeof mod === "object" && mod.default && typeof mod.default === "object") {
    return { ...mod.default, ...mod };
  }
  return mod;
}

/**
 * Allows `tsx` CJS-transpiled `.ts` modules in this repo (which has no root `"type": "module"`)
 * to resolve ESM-only `@commentzrus/protocol-sdk` cleanly under Node 20–25.
 */
function installEsmOnlyPackageShim() {
  const req = createRequire(import.meta.url);
  const Module = req("node:module");
  if (Module.__cpProtocolSdkShimInstalled) return;
  const origResolve = Module._resolveFilename;
  Module._resolveFilename = function resolveWithEsmFallback(request, parent, isMain, options) {
    try {
      return origResolve.call(this, request, parent, isMain, options);
    } catch (err) {
      if (err && err.code === "ERR_PACKAGE_PATH_NOT_EXPORTED") {
        if (request === "@commentzrus/protocol-sdk") {
          return path.resolve(REPO_ROOT, "node_modules/@commentzrus/protocol-sdk/dist/index.js");
        }
        if (request === "@commentzrus/protocol-sdk/browser") {
          return path.resolve(REPO_ROOT, "node_modules/@commentzrus/protocol-sdk/dist/browser.js");
        }
      }
      throw err;
    }
  };
  Module.__cpProtocolSdkShimInstalled = true;
}

const USAGE = `Usage:
  npx tsx scripts/worker-distribute-pools.mjs [options]
  node --import tsx scripts/worker-distribute-pools.mjs [options]
  node scripts/worker-distribute-pools.mjs --mode=http --url=<base-url> [options]

Options:
  --epoch-date=YYYY-MM-DD   Target epoch date (default: current 08:00 UTC daily epoch)
  --cursor=<poolId>         Optional starting cursorPoolId to resume strictly after
  --batch-size=10           Pools per batch, 1..50 (default: 10)
  --time-budget-ms=200000   Per-batch time budget in ms (default: 200000)
  --max-batches=200         Safety cap on total cursor iterations (default: 200)
  --max-retries=4           Max retries per batch with exponential backoff (default: 4)
  --base-delay-ms=2000      Initial backoff delay in ms (default: 2000)
  --max-delay-ms=30000      Max backoff delay in ms (default: 30000)
  --batch-delay-ms=250      Pause between batches in ms (default: 250)
  --timeout-ms=300000       HTTP timeout per batch in HTTP mode (default: 300000)
  --skip-pre-sync           Skip TopNews pre-sync & snapshot ensure in direct mode
  --skip-post-sync          Skip withdrawal/failed-sync reconciliation & TopNews cron in direct mode
  --fail-on-pool-error      Exit with code 4 if any individual pool returned status="error"
  --mode=direct|http        Execution mode (auto: direct if DATABASE_URL set without --url, else http)
  --url=https://...         Base URL for HTTP mode (env: CRON_BASE_URL, NEXT_PUBLIC_SITE_URL, APP_URL)
  -h, --help                Show this help message
`;

const EPOCH_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DAILY_CUTOFF_UTC_HOUR = 8;
const DAY_MS = 24 * 60 * 60 * 1000;

export function isValidGregorianDate(dateStr) {
  if (typeof dateStr !== "string" || !EPOCH_DATE_RE.test(dateStr)) {
    return false;
  }
  const [yStr, mStr, dStr] = dateStr.split("-");
  const y = Number(yStr);
  const m = Number(mStr);
  const d = Number(dStr);
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) {
    return false;
  }
  if (m < 1 || m > 12 || d < 1 || d > 31) {
    return false;
  }
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

export function isCursorStalled(cursorPoolId, nextCursor, processedCount) {
  if (!nextCursor) return true;
  if (cursorPoolId && nextCursor <= cursorPoolId) return true;
  if (processedCount === 0 && nextCursor === cursorPoolId) return true;
  return false;
}

function getDefaultUtcEpochDate(nowMs = Date.now()) {
  const shiftedMs = nowMs - DAILY_CUTOFF_UTC_HOUR * 60 * 60 * 1000;
  const startOfDayMs = Math.floor(shiftedMs / DAY_MS) * DAY_MS;
  return new Date(startOfDayMs).toISOString().slice(0, 10);
}

function parseIntInRange(raw, flagName, min, max) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`Invalid ${flagName}: expected integer in [${min}, ${max}], got "${raw}"`);
  }
  return n;
}

export function parseArgs(argv) {
  const opts = {
    help: false,
    epochDate: null,
    cursor: null,
    batchSize: 10,
    timeBudgetMs: 200_000,
    maxBatches: 200,
    maxRetries: 4,
    baseDelayMs: 2_000,
    maxDelayMs: 30_000,
    batchDelayMs: 250,
    timeoutMs: 300_000,
    skipPreSync: false,
    skipPostSync: false,
    failOnPoolError: false,
    mode: null,
    url: null,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      opts.help = true;
      continue;
    }
    if (arg === "--skip-pre-sync") {
      opts.skipPreSync = true;
      continue;
    }
    if (arg === "--skip-post-sync") {
      opts.skipPostSync = true;
      continue;
    }
    if (arg === "--fail-on-pool-error") {
      opts.failOnPoolError = true;
      continue;
    }

    const eqIdx = arg.indexOf("=");
    const key = eqIdx >= 0 ? arg.slice(0, eqIdx) : arg;
    const readVal = () => {
      if (eqIdx >= 0) return arg.slice(eqIdx + 1);
      if (i + 1 >= argv.length) {
        throw new Error(`Missing value for ${key}`);
      }
      return argv[++i];
    };

    switch (key) {
      case "--epoch-date": {
        const val = readVal().trim();
        if (!isValidGregorianDate(val)) {
          throw new Error(
            `Invalid --epoch-date "${val}" (expected valid Gregorian YYYY-MM-DD date)`,
          );
        }
        opts.epochDate = val;
        break;
      }
      case "--cursor": {
        const val = readVal().trim();
        if (!val || val.length > 128) {
          throw new Error(`Invalid --cursor "${val}"`);
        }
        opts.cursor = val;
        break;
      }
      case "--batch-size": {
        opts.batchSize = parseIntInRange(readVal(), "--batch-size", 1, 50);
        break;
      }
      case "--time-budget-ms": {
        opts.timeBudgetMs = parseIntInRange(readVal(), "--time-budget-ms", 5_000, 3_600_000);
        break;
      }
      case "--max-batches": {
        opts.maxBatches = parseIntInRange(readVal(), "--max-batches", 1, 5_000);
        break;
      }
      case "--max-retries": {
        opts.maxRetries = parseIntInRange(readVal(), "--max-retries", 0, 10);
        break;
      }
      case "--base-delay-ms": {
        opts.baseDelayMs = parseIntInRange(readVal(), "--base-delay-ms", 100, 120_000);
        break;
      }
      case "--max-delay-ms": {
        opts.maxDelayMs = parseIntInRange(readVal(), "--max-delay-ms", 500, 300_000);
        break;
      }
      case "--batch-delay-ms": {
        opts.batchDelayMs = parseIntInRange(readVal(), "--batch-delay-ms", 0, 60_000);
        break;
      }
      case "--timeout-ms": {
        opts.timeoutMs = parseIntInRange(readVal(), "--timeout-ms", 10_000, 1_800_000);
        break;
      }
      case "--mode": {
        const val = readVal().trim().toLowerCase();
        if (val !== "direct" && val !== "http") {
          throw new Error(`Invalid --mode "${val}" (expected "direct" or "http")`);
        }
        opts.mode = val;
        break;
      }
      case "--url": {
        opts.url = readVal().trim();
        break;
      }
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return opts;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function computeBackoffMs(attempt, baseDelayMs, maxDelayMs) {
  const exp = Math.min(maxDelayMs, baseDelayMs * 2 ** Math.max(0, attempt - 1));
  const jitter = Math.floor(Math.random() * Math.min(1_000, exp * 0.25));
  return Math.min(maxDelayMs, exp + jitter);
}

function redactErrorMessage(err) {
  const raw = err instanceof Error ? err.message : String(err);
  return raw
    .replace(/([?&](?:api[-_]?key|key|token|secret|password)=)[^&\s]+/gi, "$1[REDACTED]")
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, "$1[REDACTED]");
}

function isLocalhostHost(hostname) {
  const host = hostname.toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
}

export function resolveHttpBaseUrl(explicitUrl) {
  const raw = (
    explicitUrl ||
    process.env.CRON_BASE_URL ||
    process.env.NEXT_PUBLIC_SITE_URL ||
    process.env.APP_URL ||
    ""
  ).trim();
  if (!raw) return null;
  const parsed = new URL(raw);
  if (parsed.protocol === "http:") {
    if (!isLocalhostHost(parsed.hostname)) {
      throw new NonRetryableError(
        `Refusing cleartext http:// URL for non-localhost host "${parsed.hostname}"; use https://`,
        2,
      );
    }
  } else if (parsed.protocol !== "https:") {
    throw new NonRetryableError(`Unsupported URL protocol: ${parsed.protocol}`, 2);
  }
  return parsed.origin + parsed.pathname.replace(/\/+$/, "");
}

export function resolveCronSecret() {
  const candidates = [
    process.env.CRON_SECRET,
    process.env.COMMITTER_CRON_SECRET,
    process.env.VERCEL_CRON_SECRET,
  ];
  for (const c of candidates) {
    const trimmed = c?.trim() ?? "";
    if (trimmed.length > 0) return trimmed;
  }
  return null;
}

class NonRetryableError extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.name = "NonRetryableError";
    this.exitCode = exitCode;
  }
}

async function runWithBackoff(fn, opts, context) {
  let lastErr;
  for (let attempt = 1; attempt <= opts.maxRetries + 1; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      if (err instanceof NonRetryableError) throw err;
      lastErr = err;
      if (attempt > opts.maxRetries) break;
      const delayMs = computeBackoffMs(attempt, opts.baseDelayMs, opts.maxDelayMs);
      console.error(
        JSON.stringify({
          worker: "distribute-pools",
          event: "retry",
          ...context,
          attempt,
          maxRetries: opts.maxRetries,
          delayMs,
          error: redactErrorMessage(err),
        }),
      );
      await sleep(delayMs);
    }
  }
  throw lastErr;
}

async function runDirect(opts, epochDate) {
  if (!process.env.DATABASE_URL?.trim()) {
    throw new NonRetryableError(
      "DATABASE_URL is required for direct mode (or pass --mode=http --url=<base-url>).",
      2,
    );
  }

  let serviceMod;
  let snapshotMod;
  let prismaMod;
  try {
    installEsmOnlyPackageShim();
    serviceMod = unwrapModuleExports(await import("../src/lib/prize-pools/service.ts"));
    snapshotMod = unwrapModuleExports(
      await import("../src/lib/protocol/reputation-snapshot.ts"),
    );
    prismaMod = unwrapModuleExports(await import("../src/lib/prisma.ts"));
  } catch (err) {
    throw new NonRetryableError(
      `Direct mode requires tsx TypeScript loader. Run via:\n  npx tsx scripts/worker-distribute-pools.mjs\n  (or pass --mode=http --url=<base-url>)\nUnderlying loader error: ${redactErrorMessage(err)}`,
      2,
    );
  }

  const {
    distributeAllEligiblePools,
    reconcilePendingWithdrawals,
    reconcileFailedPoolDistributions,
  } = serviceMod;
  const { ensureReputationSnapshotForEpoch } = snapshotMod;
  const { prisma } = prismaMod;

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

  let topNewsPreSync = { triggered: false, ok: false, skipped: opts.skipPreSync };
  let reputationSnapshot = null;

  try {
    if (!opts.skipPreSync && !opts.cursor) {
      if (topNewsSyncSecret.length >= 24) {
        try {
          const res = await fetch(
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
          topNewsPreSync = { triggered: true, ok: res.ok, status: res.status };
        } catch (err) {
          topNewsPreSync = {
            triggered: true,
            ok: false,
            error: redactErrorMessage(err),
          };
        }
      }

      try {
        reputationSnapshot = await ensureReputationSnapshotForEpoch(epochDate);
      } catch (err) {
        console.error(
          JSON.stringify({
            worker: "distribute-pools",
            event: "reputation_snapshot_warn",
            error: redactErrorMessage(err),
          }),
        );
      }
    }

    let cursorPoolId = opts.cursor;
    let hasMore = true;
    let batchesRun = 0;
    let consecutiveStalls = 0;
    let totalProcessed = 0;
    let totalDistributed = 0;
    let totalSkipped = 0;
    let totalErrors = 0;
    let totalDistributedMicroUsdc = BigInt(0);

    while (hasMore) {
      if (batchesRun >= opts.maxBatches) {
        throw new Error(
          `Reached --max-batches=${opts.maxBatches} with pending pools still remaining (last cursor=${cursorPoolId ?? "null"})`,
        );
      }
      batchesRun += 1;

      const batch = await runWithBackoff(
        () =>
          distributeAllEligiblePools({
            epochDate,
            cursorPoolId,
            batchSize: opts.batchSize,
            timeBudgetMs: opts.timeBudgetMs,
          }),
        opts,
        { mode: "direct", batch: batchesRun, cursorPoolId },
      );

      totalProcessed += batch.processedCount;
      totalDistributed += batch.distributedCount;
      totalSkipped += batch.skippedCount;
      totalErrors += batch.errorCount;
      totalDistributedMicroUsdc += BigInt(batch.totalDistributedMicroUsdc || "0");

      console.error(
        JSON.stringify({
          worker: "distribute-pools",
          mode: "direct",
          event: "batch_complete",
          batch: batchesRun,
          cursorPoolId,
          nextCursorPoolId: batch.nextCursorPoolId,
          processedCount: batch.processedCount,
          distributedCount: batch.distributedCount,
          errorCount: batch.errorCount,
          remainingCount: batch.remainingCount,
          hasMore: batch.hasMore,
          timedOutBudget: batch.timedOutBudget,
          elapsedMs: batch.elapsedMs,
        }),
      );

      hasMore = Boolean(batch.hasMore);
      if (hasMore) {
        const nextCursor = batch.nextCursorPoolId ?? null;
        if (isCursorStalled(cursorPoolId, nextCursor, batch.processedCount)) {
          consecutiveStalls += 1;
          if (consecutiveStalls > opts.maxRetries) {
            throw new Error(
              `Cursor stalled without progress at cursor=${cursorPoolId ?? "null"} (nextCursor=${nextCursor ?? "null"}) after ${consecutiveStalls} attempts`,
            );
          }
          await sleep(computeBackoffMs(consecutiveStalls, opts.baseDelayMs, opts.maxDelayMs));
        } else {
          consecutiveStalls = 0;
          cursorPoolId = nextCursor;
          if (opts.batchDelayMs > 0) {
            await sleep(opts.batchDelayMs);
          }
        }
      }
    }

    let withdrawalReconciliation = { skipped: opts.skipPostSync };
    let failedSyncReconciliation = { skipped: opts.skipPostSync };
    let topNewsCron = { triggered: false, ok: false, skipped: opts.skipPostSync };

    if (!opts.skipPostSync) {
      try {
        withdrawalReconciliation = await reconcilePendingWithdrawals();
      } catch (err) {
        withdrawalReconciliation = { error: redactErrorMessage(err) };
      }
      try {
        failedSyncReconciliation = await reconcileFailedPoolDistributions();
      } catch (err) {
        failedSyncReconciliation = { error: redactErrorMessage(err) };
      }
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
        } catch (err) {
          topNewsCron = {
            triggered: true,
            ok: false,
            error: redactErrorMessage(err),
          };
        }
      }
    }

    return {
      batchesRun,
      totalProcessed,
      totalDistributed,
      totalSkipped,
      totalErrors,
      totalDistributedMicroUsdc: totalDistributedMicroUsdc.toString(),
      hasMore: false,
      topNewsPreSync,
      reputationSnapshot,
      withdrawalReconciliation,
      failedSyncReconciliation,
      topNewsCron,
    };
  } finally {
    await prisma?.$disconnect?.().catch(() => {});
  }
}

async function runHttp(opts, epochDate) {
  const baseUrl = resolveHttpBaseUrl(opts.url);
  if (!baseUrl) {
    throw new NonRetryableError(
      "HTTP mode requires --url=<base-url> or CRON_BASE_URL / NEXT_PUBLIC_SITE_URL.",
      2,
    );
  }
  const secret = resolveCronSecret();
  if (!secret) {
    throw new NonRetryableError(
      "HTTP mode requires CRON_SECRET, COMMITTER_CRON_SECRET, or VERCEL_CRON_SECRET environment variable.",
      2,
    );
  }

  let cursorPoolId = opts.cursor;
  let hasMore = true;
  let batchesRun = 0;
  let consecutiveStalls = 0;
  let totalProcessed = 0;
  let totalDistributed = 0;
  let totalErrors = 0;
  let totalDistributedMicroUsdc = BigInt(0);
  let lastMeta = null;

  while (hasMore) {
    if (batchesRun >= opts.maxBatches) {
      throw new Error(
        `Reached --max-batches=${opts.maxBatches} with pending pools still remaining (last cursor=${cursorPoolId ?? "null"})`,
      );
    }
    batchesRun += 1;

    const endpoint = new URL(`${baseUrl}/api/cron/distribute-pools`);
    endpoint.searchParams.set("epochDate", epochDate);
    endpoint.searchParams.set("batchSize", String(opts.batchSize));
    endpoint.searchParams.set("timeBudgetMs", String(Math.min(240_000, opts.timeBudgetMs)));
    endpoint.searchParams.set("chain", "0");
    if (cursorPoolId) {
      endpoint.searchParams.set("cursor", cursorPoolId);
    }

    const payload = await runWithBackoff(
      async () => {
        const res = await fetch(endpoint.toString(), {
          method: "POST",
          headers: {
            Authorization: `Bearer ${secret}`,
            Accept: "application/json",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            epochDate,
            cursor: cursorPoolId,
            batchSize: opts.batchSize,
            timeBudgetMs: Math.min(240_000, opts.timeBudgetMs),
            chain: false,
          }),
          redirect: "error",
          signal: AbortSignal.timeout(opts.timeoutMs),
        });

        const text = await res.text();
        let body = null;
        try {
          body = text ? JSON.parse(text) : null;
        } catch {
          body = null;
        }

        if (res.ok && body?.ok) {
          return body;
        }

        const detail = body?.error || text.slice(0, 240) || `HTTP ${res.status}`;
        if (res.status === 400 || res.status === 401 || res.status === 403) {
          throw new NonRetryableError(`Non-retryable HTTP ${res.status}: ${detail}`, 2);
        }
        throw new Error(`HTTP ${res.status}: ${detail}`);
      },
      opts,
      { mode: "http", batch: batchesRun, cursorPoolId },
    );

    const processedCount = Number(payload.processedCount ?? payload.poolsChecked ?? 0);
    const distributedCount = Number(payload.poolsDistributed ?? 0);
    const batchErrors = Array.isArray(payload.results)
      ? payload.results.filter((r) => r?.status === "error").length
      : 0;

    totalProcessed += processedCount;
    totalDistributed += distributedCount;
    totalErrors += batchErrors;
    totalDistributedMicroUsdc += BigInt(payload.totalDistributedMicroUsdc || "0");
    lastMeta = {
      withdrawalReconciliation: payload.withdrawalReconciliation,
      failedSyncReconciliation: payload.failedSyncReconciliation,
      topNewsCron: payload.topNewsCron,
    };

    console.error(
      JSON.stringify({
        worker: "distribute-pools",
        mode: "http",
        event: "batch_complete",
        batch: batchesRun,
        cursorPoolId,
        nextCursorPoolId: payload.nextCursorPoolId ?? null,
        processedCount,
        distributedCount,
        errorCount: batchErrors,
        remainingCount: payload.remainingCount ?? 0,
        hasMore: Boolean(payload.hasMore),
        timedOutBudget: Boolean(payload.timedOutBudget),
        elapsedMs: payload.elapsedMs ?? null,
      }),
    );

    hasMore = Boolean(payload.hasMore);
    const nextCursor = payload.nextCursorPoolId ?? null;
    if (hasMore) {
      if (isCursorStalled(cursorPoolId, nextCursor, processedCount)) {
        consecutiveStalls += 1;
        if (consecutiveStalls > opts.maxRetries) {
          throw new Error(
            `Cursor stalled without progress at cursor=${cursorPoolId ?? "null"} (nextCursor=${nextCursor ?? "null"}) after ${consecutiveStalls} attempts`,
          );
        }
        await sleep(computeBackoffMs(consecutiveStalls, opts.baseDelayMs, opts.maxDelayMs));
      } else {
        consecutiveStalls = 0;
        cursorPoolId = nextCursor;
        if (opts.batchDelayMs > 0) {
          await sleep(opts.batchDelayMs);
        }
      }
    }
  }

  return {
    batchesRun,
    totalProcessed,
    totalDistributed,
    totalSkipped: Math.max(0, totalProcessed - totalDistributed - totalErrors),
    totalErrors,
    totalDistributedMicroUsdc: totalDistributedMicroUsdc.toString(),
    hasMore: false,
    ...(lastMeta ?? {}),
  };
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`[worker-distribute-pools] ${redactErrorMessage(err)}\n`);
    console.error(USAGE);
    process.exit(2);
  }

  if (opts.help) {
    console.log(USAGE);
    process.exit(0);
  }

  const startedAt = Date.now();
  const epochDate = opts.epochDate ?? getDefaultUtcEpochDate(startedAt);
  const mode =
    opts.mode ??
    (process.env.DATABASE_URL?.trim() && !opts.url ? "direct" : "http");

  try {
    const summary =
      mode === "direct"
        ? await runDirect(opts, epochDate)
        : await runHttp(opts, epochDate);

    const exitCode = opts.failOnPoolError && summary.totalErrors > 0 ? 4 : 0;
    console.log(
      JSON.stringify({
        ok: exitCode === 0,
        worker: "distribute-pools",
        mode,
        epochDate,
        durationMs: Date.now() - startedAt,
        ...summary,
      }),
    );
    process.exit(exitCode);
  } catch (err) {
    const exitCode = err instanceof NonRetryableError ? err.exitCode : 1;
    console.error(
      JSON.stringify({
        ok: false,
        worker: "distribute-pools",
        mode,
        epochDate,
        durationMs: Date.now() - startedAt,
        exitCode,
        error: redactErrorMessage(err),
      }),
    );
    process.exit(exitCode);
  }
}

const isMainModule =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
  process.on("SIGINT", () => {
    console.error("[worker-distribute-pools] Received SIGINT, exiting.");
    process.exit(130);
  });
  process.on("SIGTERM", () => {
    console.error("[worker-distribute-pools] Received SIGTERM, exiting.");
    process.exit(143);
  });

  main();
}
