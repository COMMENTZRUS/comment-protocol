import { createHash } from "node:crypto";
import { isPrivateHostname } from "@commentzrus/protocol-sdk";

/**
 * Hardened Fair Trade Data Protocol (FTDP) HTTP client for Comment Protocol L1.
 *
 * Mirrors Panorama's `ftdp-client.js` security invariants:
 * - Single configurable base URL via `FTDP_API_BASE_URL` (falls back to `FTDP_API_URL`,
 *   defaulting to `https://ftdp-node-production.up.railway.app`), SSRF-protected.
 * - Authenticated via `x-ftdp-agent-key` (`ftdp_agt_...`) or `x-ftdp-api-key` —
 *   NEVER unauthenticated `x-ftdp-actor-id`.
 * - Strict Consent Bit 4 (`KARMA_REPUTATION = 1n << 4n = 16n`) gate.
 * - Strict zero-PII payloads (zero emails, IPs, cookies, raw user IDs, or query URLs).
 * - Non-blocking fail-open delivery so comment posting & voting never fail if `ftdp-node`
 *   is offline, slow, or unconfigured.
 */

export const DEFAULT_FTDP_API_BASE_URL = "https://ftdp-node-production.up.railway.app";
export const DEFAULT_FTDP_COMMENT_UNION_ID = "comment-protocol-union";
export const FTDP_CONSENT_BIT_KARMA_REPUTATION = BigInt(1) << BigInt(4); // Bit 4 = 16
export const DEFAULT_FTDP_CACHE_TTL_MS = 30_000;

const MAX_CACHE_ENTRIES = 64;
const MAX_FTDP_RESPONSE_BYTES = 64 * 1024;
const MAX_ARWEAVE_URL_LEN = 160;

export const ARWEAVE_URL_RE =
  /^https:\/\/arweave\.net\/[A-Za-z0-9_-]{32,64}(\/[A-Za-z0-9._-]+)*$/;
export const SOLSCAN_URL_RE =
  /^https:\/\/solscan\.io\/tx\/[1-9A-HJ-NP-Za-km-z]{64,96}(\?cluster=(devnet|testnet|mainnet-beta))?$/;
export const SAFE_UNION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/;

const IPV4_LITERAL_RE = /^\d{1,3}(\.\d{1,3}){3}$/;
const SAFE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const SAFE_CATEGORY_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const HEX_32_RE = /^[a-f0-9]{64}$/;
const VALID_ENGAGEMENT_BUCKETS = new Set([
  "comment_v1",
  "vote_v1",
  "karma_v1",
  "verified_750ms",
  "clicked",
  "ai_cited",
]);

export type FtdpEngagementBucket =
  | "comment_v1"
  | "vote_v1"
  | "karma_v1"
  | "verified_750ms"
  | "clicked"
  | "ai_cited";

export type FtdpSignalPayload = {
  unionId: string;
  publisherId: string;
  category: string;
  engagementBucket: FtdpEngagementBucket;
  consentGranted: true;
  piiFields: 0;
  consentFlags: string;
  targetHash?: string;
  uidHash?: string;
};

export type FtdpForwardResult = {
  forwarded: boolean;
  status?: number;
  reason?: string;
  error?: string;
};

export type FtdpRequestOverrides = {
  baseUrl?: string;
  unionId?: string;
  agentKey?: string;
  apiKey?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
};

export type FtdpZkReceiptResponse = {
  ok: boolean;
  cached?: boolean;
  offline?: boolean;
  error?: string;
  unionId: string | null;
  name?: string;
  piiFields?: number;
  consentRoot?: string | null;
  schemaHash?: string | null;
  consentRevocationRoot?: string | null;
  revokedCount?: number;
  proverMode?: string | null;
  arweaveTxId?: string | null;
  arweaveUrl?: string | null;
  solanaExplorerUrl?: string | null;
  zkClaim?: {
    spec: string | null;
    imageId: string | null;
    claimDigest: string | null;
    proofMode: string | null;
    groth16Verified: boolean;
  };
  fetchedAt: string;
};

export type FtdpConsentRevocationsResponse = {
  ok: boolean;
  cached?: boolean;
  offline?: boolean;
  error?: string;
  piiFields?: number;
  consentRevocationRoot?: string | null;
  revokedCount?: number;
  arweaveTxId?: string | null;
  arweaveUrl?: string | null;
  fetchedAt: string;
};

const zkReceiptCache = new Map<string, { value: FtdpZkReceiptResponse; expiresAt: number }>();
const zkReceiptInFlight = new Map<string, Promise<FtdpZkReceiptResponse>>();
let revocationsCache: {
  value: FtdpConsentRevocationsResponse | null;
  expiresAt: number;
  baseUrl: string;
} = { value: null, expiresAt: 0, baseUrl: "" };
const revocationsInFlight = new Map<string, Promise<FtdpConsentRevocationsResponse>>();

function cloneJson<T>(value: T): T {
  if (value === null || value === undefined || typeof value !== "object") return value;
  return structuredClone(value);
}

function resolveTimeoutMs(timeoutMs?: number, fallback = 5_000): number {
  const n = Number(timeoutMs);
  return Number.isFinite(n) ? Math.min(30_000, Math.max(500, n)) : fallback;
}

function resolveTtlMs(ttlMs?: number): number {
  const n = Number(ttlMs);
  return Number.isFinite(n) ? Math.max(1_000, n) : DEFAULT_FTDP_CACHE_TTL_MS;
}

async function cancelResponseBody(resp: Response | null): Promise<void> {
  try {
    if (resp?.body && typeof resp.body.cancel === "function") {
      await resp.body.cancel();
    }
  } catch {
    // ignore cancel errors
  }
}

async function readJsonWithLimit(
  resp: Response,
  maxBytes = MAX_FTDP_RESPONSE_BYTES,
): Promise<Record<string, unknown>> {
  if (resp.body && typeof resp.body.getReader === "function") {
    const reader = resp.body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.from(value);
        total += buf.length;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error("ftdp_response_too_large");
        }
        chunks.push(buf);
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // ignore
      }
    }
    try {
      return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
    } catch {
      throw new Error("ftdp_invalid_json");
    }
  }
  const text = await resp.text();
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    throw new Error("ftdp_response_too_large");
  }
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new Error("ftdp_invalid_json");
  }
}

export function clearFtdpCaches(): void {
  zkReceiptCache.clear();
  zkReceiptInFlight.clear();
  revocationsCache = { value: null, expiresAt: 0, baseUrl: "" };
  revocationsInFlight.clear();
}

/**
 * Parses an FTDP consent bitmask (decimal or `0x` hex) into a non-negative `bigint`.
 * Returns `0n` for missing or malformed values (strict fail-closed).
 */
export function parseFtdpConsentFlags(
  raw: bigint | number | string | null | undefined,
): bigint {
  const zero = BigInt(0);
  if (raw === null || raw === undefined || raw === "") return zero;
  try {
    if (typeof raw === "bigint") return raw >= zero ? raw : zero;
    if (typeof raw === "number") {
      return Number.isSafeInteger(raw) && raw >= 0 ? BigInt(raw) : zero;
    }
    const trimmed = raw.trim();
    if (!/^(?:0x[0-9a-fA-F]+|\d+)$/.test(trimmed)) return zero;
    return BigInt(trimmed);
  } catch {
    return zero;
  }
}

/**
 * Checks FTDP Consent Bit 4 (`KARMA_REPUTATION = BigInt(1) << BigInt(4) = 16`).
 */
export function hasKarmaReputationConsent(
  consentFlags: bigint | number | string | null | undefined,
): boolean {
  const parsed = parseFtdpConsentFlags(consentFlags);
  return (parsed & FTDP_CONSENT_BIT_KARMA_REPUTATION) !== BigInt(0);
}

/**
 * Resolves effective consent flags from an explicit caller bitmask (e.g. `x-ftdp-consent-flags`)
 * or optional server default (`FTDP_DEFAULT_CONSENT_FLAGS`). Defaults to `0n` (fail-closed).
 */
export function resolveEffectiveConsentFlags(
  explicitFlags?: bigint | number | string | null,
): bigint {
  if (explicitFlags !== undefined && explicitFlags !== null && explicitFlags !== "") {
    return parseFtdpConsentFlags(explicitFlags);
  }
  return parseFtdpConsentFlags(process.env.FTDP_DEFAULT_CONSENT_FLAGS);
}

/**
 * Derives a pseudonymous, zero-PII SHA-256 hash of a contributor identifier (e.g. Solana pubkey)
 * so raw user IDs, wallets, or emails are never sent to `ftdp-node`.
 */
export function hashPseudonymousContributor(subject: string): string {
  return createHash("sha256")
    .update(`ftdp:comment-protocol:uid:${subject.trim()}`, "utf8")
    .digest("hex");
}

export function getFtdpBaseUrl(overrideUrl?: string): string {
  const raw = String(
    overrideUrl ??
      process.env.FTDP_API_BASE_URL ??
      process.env.FTDP_API_URL ??
      DEFAULT_FTDP_API_BASE_URL,
  )
    .trim()
    .replace(/\/+$/, "");

  const candidate = raw || DEFAULT_FTDP_API_BASE_URL;
  if (candidate.length > 512 || /[\u0000-\u001f\u007f\\]/.test(candidate)) {
    throw new Error("invalid_ftdp_base_url");
  }
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error("invalid_ftdp_base_url");
  }
  if (parsed.username || parsed.password) {
    throw new Error("invalid_ftdp_base_url");
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  const isProd =
    String(process.env.NODE_ENV || "").toLowerCase() === "production" ||
    String(process.env.APP_ENV || "").toLowerCase() === "production";
  const isLocalHttp =
    parsed.protocol === "http:" &&
    !isProd &&
    (host === "localhost" || host === "127.0.0.1" || host === "::1");
  if (isLocalHttp) {
    return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, "");
  }
  if (parsed.protocol !== "https:") {
    throw new Error(`FTDP_API_BASE_URL must use https:// (got ${parsed.protocol})`);
  }
  if (isPrivateHostname(parsed.hostname)) {
    throw new Error("blocked_ftdp_base_url");
  }
  return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, "");
}

export function sanitizeArweaveUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_ARWEAVE_URL_LEN) return null;
  if (trimmed.includes("..") || /[@?#\u0000-\u001f\u007f\\]/.test(trimmed)) return null;
  return ARWEAVE_URL_RE.test(trimmed) ? trimmed : null;
}

export function sanitizeSolscanUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 200 || /[\u0000-\u001f\u007f\\]/.test(trimmed)) {
    return null;
  }
  return SOLSCAN_URL_RE.test(trimmed) ? trimmed : null;
}

export function buildFtdpAuthHeaders(
  opts: { agentKey?: string; apiKey?: string; userVaultKey?: string } = {},
): Record<string, string> {
  const headers: Record<string, string> = {};
  const resolvedAgentKey = String(opts.agentKey ?? process.env.FTDP_AGENT_KEY ?? "").trim();
  const resolvedApiKey = String(
    opts.apiKey ?? process.env.FTDP_API_KEY ?? process.env.FTDP_BRIDGE_TOKEN ?? "",
  ).trim();

  if (resolvedAgentKey) {
    headers["x-ftdp-agent-key"] = resolvedAgentKey;
  } else if (resolvedApiKey.startsWith("ftdp_agt_")) {
    headers["x-ftdp-agent-key"] = resolvedApiKey;
  } else if (resolvedApiKey) {
    headers["x-ftdp-api-key"] = resolvedApiKey;
  }

  if (opts.userVaultKey !== undefined && opts.userVaultKey !== "") {
    const trimmedVaultKey = String(opts.userVaultKey).trim();
    if (trimmedVaultKey.length < 32) {
      throw new Error("ftdp_user_vault_key_too_short");
    }
    headers["x-ftdp-user-vault-key"] = trimmedVaultKey;
  }

  return headers;
}

function assertCleanSignalToken(value: unknown, fieldName: string, regex: RegExp): string {
  const str = String(value ?? "").trim();
  if (!str) throw new Error(`invalid_ftdp_signal_${fieldName}`);
  if (
    str.includes("@") ||
    str.includes("?") ||
    str.includes("://") ||
    str.includes(":") ||
    IPV4_LITERAL_RE.test(str) ||
    !regex.test(str)
  ) {
    throw new Error(`pii_forbidden:${fieldName}`);
  }
  return str;
}

/**
 * Builds a strict zero-PII FTDP signal payload bound to Consent Bit 4 (`KARMA_REPUTATION`).
 */
export function buildStrictFtdpSignalPayload(input: {
  unionId?: string;
  publisherId: string;
  category: string;
  engagementBucket: FtdpEngagementBucket;
  consentFlags: bigint;
  targetHash?: string;
  uidHash?: string;
}): FtdpSignalPayload {
  if (!hasKarmaReputationConsent(input.consentFlags)) {
    throw new Error("ftdp_consent_bit4_required");
  }
  const safeUnionId = assertCleanSignalToken(
    input.unionId ?? process.env.FTDP_COMMENT_UNION_ID ?? DEFAULT_FTDP_COMMENT_UNION_ID,
    "unionId",
    SAFE_UNION_ID_RE,
  );
  const safePublisherId = assertCleanSignalToken(
    input.publisherId,
    "publisherId",
    SAFE_ID_RE,
  );
  const safeCategory = assertCleanSignalToken(
    input.category.toLowerCase(),
    "category",
    SAFE_CATEGORY_RE,
  );
  const safeBucket: FtdpEngagementBucket = VALID_ENGAGEMENT_BUCKETS.has(
    input.engagementBucket,
  )
    ? input.engagementBucket
    : "comment_v1";

  const payload: FtdpSignalPayload = {
    unionId: safeUnionId,
    publisherId: safePublisherId,
    category: safeCategory,
    engagementBucket: safeBucket,
    consentGranted: true,
    piiFields: 0,
    consentFlags: input.consentFlags.toString(),
  };

  if (input.targetHash !== undefined) {
    const cleanTarget = input.targetHash.trim().toLowerCase();
    if (!HEX_32_RE.test(cleanTarget)) {
      throw new Error("pii_forbidden:targetHash");
    }
    payload.targetHash = cleanTarget;
  }
  if (input.uidHash !== undefined) {
    const cleanUid = input.uidHash.trim().toLowerCase();
    if (!HEX_32_RE.test(cleanUid)) {
      throw new Error("pii_forbidden:uidHash");
    }
    payload.uidHash = cleanUid;
  }

  return payload;
}

/**
 * Emits a consented, zero-PII Comment Protocol event to `ftdp-node` over HTTP.
 * Strictly non-blocking & fail-open: never throws on network, auth, or timeout errors
 * so comment posting and voting UX never degrade if `ftdp-node` is unreachable.
 */
export async function forwardCommentSignalToFtdp(
  input: {
    appId: string;
    category: "comment_posted" | "vote_cast" | "karma_updated";
    engagementBucket: FtdpEngagementBucket;
    consentFlags?: bigint | number | string | null;
    targetHash?: string;
    contributorSubject?: string | null;
  } & FtdpRequestOverrides,
): Promise<FtdpForwardResult> {
  const enabledFlag = String(process.env.FTDP_SIGNAL_FORWARD_ENABLED ?? "")
    .trim()
    .toLowerCase();
  if (enabledFlag === "false") {
    return { forwarded: false, reason: "disabled" };
  }

  const effectiveFlags = resolveEffectiveConsentFlags(input.consentFlags);
  if (!hasKarmaReputationConsent(effectiveFlags)) {
    return { forwarded: false, reason: "consent_bit4_not_granted" };
  }

  const hasExplicitFetch = typeof input.fetchImpl === "function";
  const isTest = String(process.env.NODE_ENV || "").toLowerCase() === "test";
  if (isTest && !hasExplicitFetch) {
    return { forwarded: false, reason: "test_mode_skipped" };
  }

  const configured = Boolean(
    input.baseUrl ||
      process.env.FTDP_API_BASE_URL ||
      process.env.FTDP_API_URL ||
      input.agentKey ||
      process.env.FTDP_AGENT_KEY ||
      input.apiKey ||
      process.env.FTDP_API_KEY ||
      process.env.FTDP_BRIDGE_TOKEN ||
      enabledFlag === "true",
  );
  if (!configured) {
    return { forwarded: false, reason: "unconfigured" };
  }

  const doFetch = hasExplicitFetch ? input.fetchImpl! : globalThis.fetch;
  if (typeof doFetch !== "function") {
    return { forwarded: false, reason: "fetch_unavailable" };
  }

  let payload: FtdpSignalPayload;
  let targetBase: string;
  let authHeaders: Record<string, string>;
  try {
    payload = buildStrictFtdpSignalPayload({
      unionId: input.unionId,
      publisherId: input.appId,
      category: input.category,
      engagementBucket: input.engagementBucket,
      consentFlags: effectiveFlags,
      targetHash: input.targetHash,
      uidHash: input.contributorSubject
        ? hashPseudonymousContributor(input.contributorSubject)
        : undefined,
    });
    targetBase = getFtdpBaseUrl(input.baseUrl);
    authHeaders = buildFtdpAuthHeaders({
      agentKey: input.agentKey,
      apiKey: input.apiKey,
    });
  } catch (err) {
    return {
      forwarded: false,
      reason: "validation_failed",
      error: err instanceof Error ? err.message : "invalid_ftdp_payload",
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    resolveTimeoutMs(input.timeoutMs, 5_000),
  );
  let resp: Response | null = null;
  try {
    resp = await doFetch(
      `${targetBase}/v1/unions/${encodeURIComponent(payload.unionId)}/signals`,
      {
        method: "POST",
        redirect: "error",
        signal: controller.signal,
        headers: {
          "content-type": "application/json",
          ...authHeaders,
        },
        body: JSON.stringify(payload),
      },
    );
    await cancelResponseBody(resp);
    return {
      forwarded: Boolean(resp.ok || resp.status === 202),
      status: Number.isInteger(resp.status) ? resp.status : 0,
    };
  } catch (err) {
    await cancelResponseBody(resp);
    return {
      forwarded: false,
      status: 0,
      error:
        err instanceof Error && err.name === "AbortError"
          ? "ftdp_timeout"
          : "ftdp_forward_error",
    };
  } finally {
    clearTimeout(timer);
  }
}

export function emitFtdpCommentEvent(
  params: {
    appId: string;
    targetHash: string;
    authorWallet: string;
    consentFlags?: bigint | number | string | null;
  } & FtdpRequestOverrides,
): Promise<FtdpForwardResult> {
  return forwardCommentSignalToFtdp({
    appId: params.appId,
    category: "comment_posted",
    engagementBucket: "comment_v1",
    targetHash: params.targetHash,
    contributorSubject: params.authorWallet,
    consentFlags: params.consentFlags,
    baseUrl: params.baseUrl,
    unionId: params.unionId,
    agentKey: params.agentKey,
    apiKey: params.apiKey,
    timeoutMs: params.timeoutMs,
    fetchImpl: params.fetchImpl,
  });
}

export function emitFtdpVoteEvent(
  params: {
    appId: string;
    targetHash?: string;
    voterSubject: string;
    consentFlags?: bigint | number | string | null;
  } & FtdpRequestOverrides,
): Promise<FtdpForwardResult> {
  return forwardCommentSignalToFtdp({
    appId: params.appId,
    category: "vote_cast",
    engagementBucket: "vote_v1",
    targetHash: params.targetHash,
    contributorSubject: params.voterSubject,
    consentFlags: params.consentFlags,
    baseUrl: params.baseUrl,
    unionId: params.unionId,
    agentKey: params.agentKey,
    apiKey: params.apiKey,
    timeoutMs: params.timeoutMs,
    fetchImpl: params.fetchImpl,
  });
}

export function emitFtdpKarmaEvent(
  params: {
    appId: string;
    contributorSubject: string;
    consentFlags?: bigint | number | string | null;
  } & FtdpRequestOverrides,
): Promise<FtdpForwardResult> {
  return forwardCommentSignalToFtdp({
    appId: params.appId,
    category: "karma_updated",
    engagementBucket: "karma_v1",
    contributorSubject: params.contributorSubject,
    consentFlags: params.consentFlags,
    baseUrl: params.baseUrl,
    unionId: params.unionId,
    agentKey: params.agentKey,
    apiKey: params.apiKey,
    timeoutMs: params.timeoutMs,
    fetchImpl: params.fetchImpl,
  });
}

export async function fetchFtdpZkReceipt(
  unionId = DEFAULT_FTDP_COMMENT_UNION_ID,
  options: {
    fetchImpl?: typeof fetch;
    bypassCache?: boolean;
    ttlMs?: number;
    baseUrl?: string;
    timeoutMs?: number;
    nowMs?: number;
  } = {},
): Promise<FtdpZkReceiptResponse> {
  const nowMs = options.nowMs ?? Date.now();
  const safeUnionId = (unionId || DEFAULT_FTDP_COMMENT_UNION_ID).trim();
  if (!SAFE_UNION_ID_RE.test(safeUnionId)) {
    return {
      ok: false,
      offline: false,
      error: "invalid_union_id",
      unionId: null,
      fetchedAt: new Date(nowMs).toISOString(),
    };
  }

  let resolvedBase: string;
  try {
    resolvedBase = getFtdpBaseUrl(options.baseUrl);
  } catch {
    return {
      ok: false,
      offline: true,
      error: "invalid_ftdp_base_url",
      unionId: safeUnionId,
      fetchedAt: new Date(nowMs).toISOString(),
    };
  }

  const cacheKey = `${resolvedBase}|${safeUnionId}`;
  const cached = zkReceiptCache.get(cacheKey);
  if (!options.bypassCache && cached && nowMs < cached.expiresAt) {
    return { ...cloneJson(cached.value), cached: true };
  }

  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchFn !== "function") {
    return {
      ok: false,
      offline: true,
      error: "fetch_unavailable",
      unionId: safeUnionId,
      fetchedAt: new Date(nowMs).toISOString(),
    };
  }

  if (!options.bypassCache && zkReceiptInFlight.has(cacheKey)) {
    const shared = await zkReceiptInFlight.get(cacheKey)!;
    return shared.ok ? { ...cloneJson(shared), cached: true } : cloneJson(shared);
  }

  const run = (async (): Promise<FtdpZkReceiptResponse> => {
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      resolveTimeoutMs(options.timeoutMs, 5_000),
    );
    let resp: Response | null = null;
    try {
      resp = await fetchFn(
        `${resolvedBase}/v1/zk/receipts/${encodeURIComponent(safeUnionId)}`,
        {
          method: "GET",
          redirect: "error",
          signal: controller.signal,
          headers: { accept: "application/json" },
        },
      );
      if (!resp.ok) {
        await cancelResponseBody(resp);
        return {
          ok: false,
          offline: true,
          error: `ftdp_http_${resp.status}`,
          unionId: safeUnionId,
          fetchedAt: new Date(nowMs).toISOString(),
        };
      }
      const raw = await readJsonWithLimit(resp, MAX_FTDP_RESPONSE_BYTES);
      const zk = (raw.zkClaim ?? {}) as Record<string, unknown>;
      const value: FtdpZkReceiptResponse = {
        ok: true,
        cached: false,
        unionId: String(raw.unionId || safeUnionId),
        name: String(raw.name || ""),
        piiFields: Number(raw.piiFields ?? 0),
        consentRoot: raw.consentRoot ? String(raw.consentRoot) : null,
        schemaHash: raw.schemaHash ? String(raw.schemaHash) : null,
        consentRevocationRoot: raw.consentRevocationRoot
          ? String(raw.consentRevocationRoot)
          : null,
        revokedCount: Number(raw.revokedCount ?? 0),
        proverMode: raw.proverMode ? String(raw.proverMode) : null,
        arweaveTxId: raw.arweaveTxId ? String(raw.arweaveTxId) : null,
        arweaveUrl: sanitizeArweaveUrl(raw.arweaveUrl),
        solanaExplorerUrl: sanitizeSolscanUrl(raw.solanaExplorerUrl),
        zkClaim: {
          spec: zk.spec ? String(zk.spec) : null,
          imageId: zk.imageId ? String(zk.imageId) : null,
          claimDigest: zk.claimDigest ? String(zk.claimDigest) : null,
          proofMode: zk.proofMode ? String(zk.proofMode) : null,
          groth16Verified: Boolean(zk.groth16Verified),
        },
        fetchedAt: new Date(nowMs).toISOString(),
      };
      if (zkReceiptCache.size >= MAX_CACHE_ENTRIES) {
        const oldest = zkReceiptCache.keys().next().value;
        if (oldest !== undefined) zkReceiptCache.delete(oldest);
      }
      zkReceiptCache.set(cacheKey, {
        value: cloneJson(value),
        expiresAt: nowMs + resolveTtlMs(options.ttlMs),
      });
      return cloneJson(value);
    } catch (err) {
      await cancelResponseBody(resp);
      const code =
        err instanceof Error && err.name === "AbortError"
          ? "ftdp_timeout"
          : err instanceof Error &&
              (err.message === "ftdp_response_too_large" ||
                err.message === "ftdp_invalid_json")
            ? err.message
            : "ftdp_fetch_error";
      return {
        ok: false,
        offline: true,
        error: code,
        unionId: safeUnionId,
        fetchedAt: new Date(nowMs).toISOString(),
      };
    } finally {
      clearTimeout(timer);
    }
  })();

  if (!options.bypassCache) zkReceiptInFlight.set(cacheKey, run);
  try {
    return await run;
  } finally {
    if (!options.bypassCache && zkReceiptInFlight.get(cacheKey) === run) {
      zkReceiptInFlight.delete(cacheKey);
    }
  }
}

export async function fetchFtdpConsentRevocations(
  options: {
    fetchImpl?: typeof fetch;
    bypassCache?: boolean;
    ttlMs?: number;
    baseUrl?: string;
    timeoutMs?: number;
    nowMs?: number;
  } = {},
): Promise<FtdpConsentRevocationsResponse> {
  const nowMs = options.nowMs ?? Date.now();
  let resolvedBase: string;
  try {
    resolvedBase = getFtdpBaseUrl(options.baseUrl);
  } catch {
    return {
      ok: false,
      offline: true,
      error: "invalid_ftdp_base_url",
      fetchedAt: new Date(nowMs).toISOString(),
    };
  }

  if (
    !options.bypassCache &&
    revocationsCache.value &&
    revocationsCache.baseUrl === resolvedBase &&
    nowMs < revocationsCache.expiresAt
  ) {
    return { ...cloneJson(revocationsCache.value), cached: true };
  }

  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchFn !== "function") {
    return {
      ok: false,
      offline: true,
      error: "fetch_unavailable",
      fetchedAt: new Date(nowMs).toISOString(),
    };
  }

  if (!options.bypassCache && revocationsInFlight.has(resolvedBase)) {
    const shared = await revocationsInFlight.get(resolvedBase)!;
    return shared.ok ? { ...cloneJson(shared), cached: true } : cloneJson(shared);
  }

  const run = (async (): Promise<FtdpConsentRevocationsResponse> => {
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      resolveTimeoutMs(options.timeoutMs, 5_000),
    );
    let resp: Response | null = null;
    try {
      resp = await fetchFn(`${resolvedBase}/v1/consent/revocations`, {
        method: "GET",
        redirect: "error",
        signal: controller.signal,
        headers: { accept: "application/json" },
      });
      if (!resp.ok) {
        await cancelResponseBody(resp);
        return {
          ok: false,
          offline: true,
          error: `ftdp_http_${resp.status}`,
          fetchedAt: new Date(nowMs).toISOString(),
        };
      }
      const raw = await readJsonWithLimit(resp, MAX_FTDP_RESPONSE_BYTES);
      const value: FtdpConsentRevocationsResponse = {
        ok: true,
        cached: false,
        piiFields: Number(raw.piiFields ?? 0),
        consentRevocationRoot: raw.consentRevocationRoot
          ? String(raw.consentRevocationRoot)
          : null,
        revokedCount: Number(raw.revokedCount ?? 0),
        arweaveTxId: raw.arweaveTxId ? String(raw.arweaveTxId) : null,
        arweaveUrl: sanitizeArweaveUrl(raw.arweaveUrl),
        fetchedAt: new Date(nowMs).toISOString(),
      };
      revocationsCache = {
        value: cloneJson(value),
        baseUrl: resolvedBase,
        expiresAt: nowMs + resolveTtlMs(options.ttlMs),
      };
      return cloneJson(value);
    } catch (err) {
      await cancelResponseBody(resp);
      const code =
        err instanceof Error && err.name === "AbortError"
          ? "ftdp_timeout"
          : err instanceof Error &&
              (err.message === "ftdp_response_too_large" ||
                err.message === "ftdp_invalid_json")
            ? err.message
            : "ftdp_fetch_error";
      return {
        ok: false,
        offline: true,
        error: code,
        fetchedAt: new Date(nowMs).toISOString(),
      };
    } finally {
      clearTimeout(timer);
    }
  })();

  if (!options.bypassCache) revocationsInFlight.set(resolvedBase, run);
  try {
    return await run;
  } finally {
    if (!options.bypassCache && revocationsInFlight.get(resolvedBase) === run) {
      revocationsInFlight.delete(resolvedBase);
    }
  }
}
