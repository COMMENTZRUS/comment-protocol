#!/usr/bin/env node
/**
 * Standalone Railway / VPS worker entrypoint for the daily Reputation Snapshot job.
 *
 * Avoids Vercel's 300s serverless timeout by executing `createAndAnchorReputationSnapshot`
 * directly against Postgres / Solana / IPFS / Arweave via `tsx`, OR by invoking the
 * authenticated `/api/cron/reputation-snapshot` endpoint in HTTP mode.
 *
 * Usage (Direct mode — recommended on Railway/VPS with DATABASE_URL set):
 *   npx tsx scripts/worker-reputation-snapshot.mjs [--epoch-date=YYYY-MM-DD] [--force]
 *   node --import tsx scripts/worker-reputation-snapshot.mjs [--epoch-date=YYYY-MM-DD] [--force]
 *
 * Usage (HTTP mode — plain Node.js with CRON_SECRET + CRON_BASE_URL or --url):
 *   node scripts/worker-reputation-snapshot.mjs --mode=http --url=https://www.commentprotocol.com
 *
 * Exit codes:
 *   0 — Snapshot anchored / indexed / already existed / empty ecosystem
 *   1 — Fatal or exhausted-retries execution error
 *   2 — Invalid CLI arguments or missing required environment variables
 *   3 — Immutable on-chain root conflict (SnapshotRootConflictError / HTTP 409)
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
  npx tsx scripts/worker-reputation-snapshot.mjs [options]
  node --import tsx scripts/worker-reputation-snapshot.mjs [options]
  node scripts/worker-reputation-snapshot.mjs --mode=http --url=<base-url> [options]

Options:
  --epoch-date=YYYY-MM-DD   Target epoch date (default: UTC epoch with 10m lookahead)
  --force                   Force rebuild if not yet anchored on-chain or referenced by distributions
  --mode=direct|http        Execution mode (auto: direct if DATABASE_URL set without --url, else http)
  --url=https://...         Base URL for HTTP mode (env: CRON_BASE_URL, NEXT_PUBLIC_SITE_URL, APP_URL)
  --max-retries=3           Max retry attempts on transient failures (default: 3)
  --base-delay-ms=2000      Initial exponential backoff delay in ms (default: 2000)
  --max-delay-ms=30000      Maximum exponential backoff delay in ms (default: 30000)
  --timeout-ms=360000       HTTP request timeout in ms for HTTP mode (default: 360000)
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

function resolveDefaultSnapshotEpochDate(nowMs = Date.now()) {
  // Aligns with the 07:55 UTC cron 10-minute lookahead into the 08:00 UTC epoch boundary.
  const shiftedMs = nowMs + 10 * 60 * 1000 - DAILY_CUTOFF_UTC_HOUR * 60 * 60 * 1000;
  const startOfDayMs = Math.floor(shiftedMs / DAY_MS) * DAY_MS;
  return new Date(startOfDayMs).toISOString().slice(0, 10);
}

function parsePositiveInt(raw, flagName, min, max) {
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
    force: false,
    mode: null,
    url: null,
    maxRetries: 3,
    baseDelayMs: 2_000,
    maxDelayMs: 30_000,
    timeoutMs: 360_000,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      opts.help = true;
      continue;
    }
    if (arg === "--force") {
      opts.force = true;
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
      case "--max-retries": {
        opts.maxRetries = parsePositiveInt(readVal(), "--max-retries", 0, 10);
        break;
      }
      case "--base-delay-ms": {
        opts.baseDelayMs = parsePositiveInt(readVal(), "--base-delay-ms", 100, 120_000);
        break;
      }
      case "--max-delay-ms": {
        opts.maxDelayMs = parsePositiveInt(readVal(), "--max-delay-ms", 500, 300_000);
        break;
      }
      case "--timeout-ms": {
        opts.timeoutMs = parsePositiveInt(readVal(), "--timeout-ms", 5_000, 1_800_000);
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

async function runDirect(opts, epochDate) {
  if (!process.env.DATABASE_URL?.trim()) {
    throw new NonRetryableError(
      "DATABASE_URL is required for direct mode (or pass --mode=http --url=<base-url>).",
      2,
    );
  }

  let snapshotMod;
  let prismaMod;
  try {
    installEsmOnlyPackageShim();
    snapshotMod = unwrapModuleExports(
      await import("../src/lib/protocol/reputation-snapshot.ts"),
    );
    prismaMod = unwrapModuleExports(await import("../src/lib/prisma.ts"));
  } catch (err) {
    throw new NonRetryableError(
      `Direct mode requires tsx TypeScript loader. Run via:\n  npx tsx scripts/worker-reputation-snapshot.mjs\n  (or pass --mode=http --url=<base-url>)\nUnderlying loader error: ${redactErrorMessage(err)}`,
      2,
    );
  }

  const { createAndAnchorReputationSnapshot, SnapshotRootConflictError } = snapshotMod;
  const { prisma } = prismaMod;

  try {
    let lastErr;
    for (let attempt = 1; attempt <= opts.maxRetries + 1; attempt++) {
      try {
        const snapshot = await createAndAnchorReputationSnapshot(epochDate, {
          force: opts.force,
        });
        return { snapshot, attempts: attempt };
      } catch (err) {
        if (err instanceof SnapshotRootConflictError || err?.status === 409) {
          throw new NonRetryableError(redactErrorMessage(err), 3);
        }
        lastErr = err;
        if (attempt > opts.maxRetries) break;
        const delayMs = computeBackoffMs(attempt, opts.baseDelayMs, opts.maxDelayMs);
        console.error(
          JSON.stringify({
            worker: "reputation-snapshot",
            mode: "direct",
            event: "retry",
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

  const endpoint = new URL(`${baseUrl}/api/cron/reputation-snapshot`);
  endpoint.searchParams.set("epochDate", epochDate);
  if (opts.force) {
    endpoint.searchParams.set("force", "true");
  }

  let lastErr;
  for (let attempt = 1; attempt <= opts.maxRetries + 1; attempt++) {
    try {
      const res = await fetch(endpoint.toString(), {
        method: "POST",
        headers: {
          Authorization: `Bearer ${secret}`,
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ epochDate, force: opts.force }),
        redirect: "error",
        signal: AbortSignal.timeout(opts.timeoutMs),
      });

      const text = await res.text();
      let payload = null;
      try {
        payload = text ? JSON.parse(text) : null;
      } catch {
        payload = null;
      }

      if (res.ok && payload?.ok) {
        return { snapshot: payload.snapshot ?? payload, attempts: attempt };
      }

      const detail = payload?.error || text.slice(0, 240) || `HTTP ${res.status}`;
      if (res.status === 409) {
        throw new NonRetryableError(`Root conflict (HTTP 409): ${detail}`, 3);
      }
      if (res.status === 400 || res.status === 401 || res.status === 403) {
        throw new NonRetryableError(`Non-retryable HTTP ${res.status}: ${detail}`, 2);
      }

      throw new Error(`HTTP ${res.status}: ${detail}`);
    } catch (err) {
      if (err instanceof NonRetryableError) throw err;
      lastErr = err;
      if (attempt > opts.maxRetries) break;
      const delayMs = computeBackoffMs(attempt, opts.baseDelayMs, opts.maxDelayMs);
      console.error(
        JSON.stringify({
          worker: "reputation-snapshot",
          mode: "http",
          event: "retry",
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

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`[worker-reputation-snapshot] ${redactErrorMessage(err)}\n`);
    console.error(USAGE);
    process.exit(2);
  }

  if (opts.help) {
    console.log(USAGE);
    process.exit(0);
  }

  const startedAt = Date.now();
  const epochDate = opts.epochDate ?? resolveDefaultSnapshotEpochDate(startedAt);
  const mode =
    opts.mode ??
    (process.env.DATABASE_URL?.trim() && !opts.url ? "direct" : "http");

  try {
    const result =
      mode === "direct"
        ? await runDirect(opts, epochDate)
        : await runHttp(opts, epochDate);

    console.log(
      JSON.stringify({
        ok: true,
        worker: "reputation-snapshot",
        mode,
        epochDate,
        force: opts.force,
        attempts: result.attempts,
        durationMs: Date.now() - startedAt,
        snapshot: result.snapshot,
      }),
    );
    process.exit(0);
  } catch (err) {
    const exitCode = err instanceof NonRetryableError ? err.exitCode : 1;
    console.error(
      JSON.stringify({
        ok: false,
        worker: "reputation-snapshot",
        mode,
        epochDate,
        force: opts.force,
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
    console.error("[worker-reputation-snapshot] Received SIGINT, exiting.");
    process.exit(130);
  });
  process.on("SIGTERM", () => {
    console.error("[worker-reputation-snapshot] Received SIGTERM, exiting.");
    process.exit(143);
  });

  main();
}
