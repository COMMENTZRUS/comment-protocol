import { createHmac } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { isValidArweaveTxId } from "@ftdp/da-anchor";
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
    let parsed: unknown;
    try {
      parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      throw new Error("ftdp_invalid_json");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("ftdp_invalid_json");
    }
    return parsed as Record<string, unknown>;
  }
  const text = await resp.text();
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    throw new Error("ftdp_response_too_large");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("ftdp_invalid_json");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("ftdp_invalid_json");
  }
  return parsed as Record<string, unknown>;
}

export function clearFtdpCaches(): void {
  zkReceiptCache.clear();
  zkReceiptInFlight.clear();
  revocationsCache = { value: null, expiresAt: 0, baseUrl: "" };
  revocationsInFlight.clear();
}

const MAX_CONSENT_FLAGS = (BigInt(1) << BigInt(64)) - BigInt(1);

/**
 * Parses an FTDP consent bitmask (decimal or `0x` hex, bounded to unsigned 64-bit)
 * into a non-negative `bigint`. Returns `0n` for missing, oversized, or malformed values.
 */
export function parseFtdpConsentFlags(
  raw: bigint | number | string | null | undefined,
): bigint {
  const zero = BigInt(0);
  if (raw === null || raw === undefined || raw === "") return zero;
  try {
    if (typeof raw === "bigint") {
      return raw >= zero && raw <= MAX_CONSENT_FLAGS ? raw : zero;
    }
    if (typeof raw === "number") {
      return Number.isSafeInteger(raw) && raw >= 0 ? BigInt(raw) : zero;
    }
    const trimmed = raw.trim();
    if (!/^(?:0x[0-9a-fA-F]{1,16}|\d{1,20})$/.test(trimmed)) return zero;
    const parsed = BigInt(trimmed);
    return parsed <= MAX_CONSENT_FLAGS ? parsed : zero;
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

export const MIN_FTDP_UID_HMAC_SECRET_LENGTH = 32;

/**
 * Resolves effective consent flags strictly from an explicit caller bitmask
 * (e.g. `x-ftdp-consent-flags`). Always defaults to `0n` (fail-closed) when omitted
 * or blank — never falls back to a server-wide opt-in env variable (M-V4-31).
 */
export function resolveEffectiveConsentFlags(
  explicitFlags?: bigint | number | string | null,
): bigint {
  if (explicitFlags === undefined || explicitFlags === null) {
    return BigInt(0);
  }
  if (typeof explicitFlags === "string") {
    const trimmed = explicitFlags.trim();
    return trimmed.length > 0 ? parseFtdpConsentFlags(trimmed) : BigInt(0);
  }
  return parseFtdpConsentFlags(explicitFlags);
}

/**
 * Derives a keyed HMAC-SHA256 pseudonymous hash of a contributor identifier (e.g. Solana pubkey)
 * strictly using the dedicated `FTDP_UID_HMAC_SECRET` (or explicit `hmacSecret` argument) of at
 * least 32 characters — NEVER falling back to outbound API keys shared with `ftdp-node`.
 * Fails closed (`undefined`) when unconfigured or shorter than 32 characters (M-V4-31).
 */
export function hashPseudonymousContributor(
  subject: string,
  hmacSecret?: string,
): string | undefined {
  const secret = String(hmacSecret ?? process.env.FTDP_UID_HMAC_SECRET ?? "").trim();
  const cleanSubject = subject.trim();
  if (secret.length < MIN_FTDP_UID_HMAC_SECRET_LENGTH || !cleanSubject) {
    return undefined;
  }
  return createHmac("sha256", secret)
    .update(`ftdp:comment-protocol:uid:${cleanSubject}`, "utf8")
    .digest("hex");
}

function sanitizeHex32(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase();
  return HEX_32_RE.test(trimmed) ? trimmed : null;
}

function sanitizeArweaveTxId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return isValidArweaveTxId(trimmed) ? trimmed : null;
}

function sanitizeNonNegativeInt(raw: unknown): number {
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 0 ? n : 0;
}

function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split(".").map((p) => Number.parseInt(p, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b, c] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 169 && b === 254) return true; // Link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC 1918
  if (a === 192 && b === 168) return true; // RFC 1918
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // IETF / TEST-NET-1
  if (a === 198 && (b === 18 || b === 19)) return true; // Benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // Multicast & reserved
  return false;
}

function expandIpv6Hextets(ip: string): number[] | null {
  const lower = ip.toLowerCase();
  // Convert trailing embedded IPv4 (e.g. ::ffff:127.0.0.1) into two 16-bit hextets
  let normalized = lower;
  const lastColon = normalized.lastIndexOf(":");
  if (lastColon !== -1 && normalized.slice(lastColon + 1).includes(".")) {
    const v4Part = normalized.slice(lastColon + 1);
    if (isIP(v4Part) !== 4) return null;
    const octets = v4Part.split(".").map((n) => Number.parseInt(n, 10));
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    normalized = `${normalized.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = normalized.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":").filter(Boolean) : [];
  if (halves.length === 1 && left.length !== 8) return null;
  if (halves.length === 2 && left.length + right.length >= 8) return null;
  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
  const all = [...left, ...Array<string>(missing).fill("0"), ...right];
  if (all.length !== 8) return null;
  const nums = all.map((h) => (/^[0-9a-f]{1,4}$/.test(h) ? Number.parseInt(h, 16) : -1));
  return nums.some((n) => n < 0 || n > 0xffff) ? null : nums;
}

export function isPrivateOrReservedIp(rawIp: string): boolean {
  const cleaned = rawIp
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .split("%")[0];
  const family = isIP(cleaned);
  if (family === 4) {
    return isPrivateOrReservedIpv4(cleaned);
  }
  if (family === 6) {
    const hextets = expandIpv6Hextets(cleaned);
    if (!hextets) return true;
    const isAllZeroExceptLast = hextets.slice(0, 7).every((h) => h === 0);
    // Unspecified :: and loopback ::1
    if (isAllZeroExceptLast && (hextets[7] === 0 || hextets[7] === 1)) return true;
    // IPv4-mapped ::ffff:0:0/96 or IPv4-compatible ::/96
    const isIpv4Mapped =
      hextets[0] === 0 &&
      hextets[1] === 0 &&
      hextets[2] === 0 &&
      hextets[3] === 0 &&
      hextets[4] === 0 &&
      (hextets[5] === 0xffff || hextets[5] === 0);
    if (isIpv4Mapped) {
      const a = (hextets[6] >> 8) & 0xff;
      const b = hextets[6] & 0xff;
      const c = (hextets[7] >> 8) & 0xff;
      const d = hextets[7] & 0xff;
      return isPrivateOrReservedIpv4(`${a}.${b}.${c}.${d}`);
    }
    const first = hextets[0];
    if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
    if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((first & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    if (first === 0x0064 && hextets[1] === 0xff9b) return true; // NAT64 64:ff9b::/96
    if (first === 0x0100 && hextets[1] === 0 && hextets[2] === 0 && hextets[3] === 0) return true; // 100::/64 discard
    if (first === 0x2001 && hextets[1] === 0x0db8) return true; // Documentation
    if (first === 0x2002) return true; // 6to4 (can encapsulate private IPv4)
    return false;
  }
  return true;
}

function isAllowedDevLocalHttpUrl(parsed: URL): boolean {
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  const isProd =
    String(process.env.NODE_ENV || "").toLowerCase() === "production" ||
    String(process.env.APP_ENV || "").toLowerCase() === "production";
  return (
    parsed.protocol === "http:" &&
    !isProd &&
    (host === "localhost" || host === "127.0.0.1" || host === "::1")
  );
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
  if (isAllowedDevLocalHttpUrl(parsed)) {
    return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, "");
  }
  if (parsed.protocol !== "https:") {
    throw new Error(`FTDP_API_BASE_URL must use https:// (got ${parsed.protocol})`);
  }
  if (isPrivateHostname(host) || (isIP(host) !== 0 && isPrivateOrReservedIp(host))) {
    throw new Error("blocked_ftdp_base_url");
  }
  return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, "");
}

const DNS_LOOKUP_TIMEOUT_MS = 3_000;

/**
 * Resolves all DNS A/AAAA records via `dns.lookup(host, { all: true })` and verifies that
 * every resolved IP address is globally routable (blocking DNS-rebinding & private-IP SSRF) (M-V4-31).
 */
export async function validateFtdpBaseUrlDns(
  resolvedBaseUrl: string,
  lookupImpl: typeof dnsLookup = dnsLookup,
): Promise<void> {
  let parsed: URL;
  try {
    parsed = new URL(resolvedBaseUrl);
  } catch {
    throw new Error("invalid_ftdp_base_url");
  }
  if (isAllowedDevLocalHttpUrl(parsed)) {
    return;
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (!host || isPrivateHostname(host)) {
    throw new Error("blocked_ftdp_base_url");
  }
  if (isIP(host) !== 0) {
    if (isPrivateOrReservedIp(host)) {
      throw new Error("blocked_ftdp_base_url");
    }
    return;
  }

  let timer: NodeJS.Timeout | undefined;
  let records: Array<{ address: string; family: number }>;
  try {
    records = await Promise.race([
      lookupImpl(host, { all: true }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("blocked_ftdp_base_url")), DNS_LOOKUP_TIMEOUT_MS);
      }),
    ]);
  } catch {
    throw new Error("blocked_ftdp_base_url");
  } finally {
    if (timer) clearTimeout(timer);
  }

  if (!Array.isArray(records) || records.length === 0) {
    throw new Error("blocked_ftdp_base_url");
  }
  for (const record of records) {
    if (!record?.address || isPrivateOrReservedIp(record.address)) {
      throw new Error("blocked_ftdp_base_url");
    }
  }
}

/**
 * Validates both syntax/hostname rules (`getFtdpBaseUrl`) and DNS IP resolution
 * (`validateFtdpBaseUrlDns`) for an FTDP base URL.
 */
export async function resolveValidatedFtdpBaseUrl(
  overrideUrl?: string,
  options?: { skipDns?: boolean; lookupImpl?: typeof dnsLookup },
): Promise<string> {
  const base = getFtdpBaseUrl(overrideUrl);
  if (!options?.skipDns) {
    await validateFtdpBaseUrlDns(base, options?.lookupImpl);
  }
  return base;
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
    authHeaders = buildFtdpAuthHeaders({
      agentKey: input.agentKey,
      apiKey: input.apiKey,
    });
    if (Object.keys(authHeaders).length === 0) {
      return { forwarded: false, reason: "missing_auth_key" };
    }
    const uidHash = input.contributorSubject
      ? hashPseudonymousContributor(input.contributorSubject)
      : undefined;
    payload = buildStrictFtdpSignalPayload({
      unionId: input.unionId,
      publisherId: input.appId,
      category: input.category,
      engagementBucket: input.engagementBucket,
      consentFlags: effectiveFlags,
      targetHash: input.targetHash,
      uidHash,
    });
    targetBase = getFtdpBaseUrl(input.baseUrl);
    const isBuiltInDefault = targetBase === DEFAULT_FTDP_API_BASE_URL;
    if (!isBuiltInDefault || !hasExplicitFetch) {
      await validateFtdpBaseUrlDns(targetBase);
    }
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
    resolveTimeoutMs(input.timeoutMs, 2_000),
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
    const hasExplicitFetch = typeof options.fetchImpl === "function";
    if (resolvedBase !== DEFAULT_FTDP_API_BASE_URL || !hasExplicitFetch) {
      await validateFtdpBaseUrlDns(resolvedBase);
    }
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
        unionId:
          typeof raw.unionId === "string" && SAFE_UNION_ID_RE.test(raw.unionId.trim())
            ? raw.unionId.trim()
            : safeUnionId,
        name: typeof raw.name === "string" ? raw.name.slice(0, 128) : "",
        piiFields: sanitizeNonNegativeInt(raw.piiFields),
        consentRoot: sanitizeHex32(raw.consentRoot),
        schemaHash: sanitizeHex32(raw.schemaHash),
        consentRevocationRoot: sanitizeHex32(raw.consentRevocationRoot),
        revokedCount: sanitizeNonNegativeInt(raw.revokedCount),
        proverMode:
          typeof raw.proverMode === "string" ? raw.proverMode.slice(0, 64) : null,
        arweaveTxId: sanitizeArweaveTxId(raw.arweaveTxId),
        arweaveUrl: sanitizeArweaveUrl(raw.arweaveUrl),
        solanaExplorerUrl: sanitizeSolscanUrl(raw.solanaExplorerUrl),
        zkClaim: {
          spec: typeof zk.spec === "string" ? zk.spec.slice(0, 64) : null,
          imageId: sanitizeHex32(zk.imageId),
          claimDigest: sanitizeHex32(zk.claimDigest),
          proofMode: typeof zk.proofMode === "string" ? zk.proofMode.slice(0, 64) : null,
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
    const hasExplicitFetch = typeof options.fetchImpl === "function";
    if (resolvedBase !== DEFAULT_FTDP_API_BASE_URL || !hasExplicitFetch) {
      await validateFtdpBaseUrlDns(resolvedBase);
    }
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
        piiFields: sanitizeNonNegativeInt(raw.piiFields),
        consentRevocationRoot: sanitizeHex32(raw.consentRevocationRoot),
        revokedCount: sanitizeNonNegativeInt(raw.revokedCount),
        arweaveTxId: sanitizeArweaveTxId(raw.arweaveTxId),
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
