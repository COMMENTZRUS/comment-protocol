import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { prisma } from "@/lib/prisma";
import { HUMANITY_TIER_VERIFIED_HUMAN } from "@/lib/protocol/humanity";

const OAUTH_STATE_TTL_MS = 15 * 60 * 1000; // 15 minutes
const HTTP_TIMEOUT_MS = 10_000;
const DEFAULT_REDIRECT_URI = "https://www.commentprotocol.com/humanity/callback";
const DEFAULT_SCOPES = ["identity:read"];
/** Bounded fallback expiry (90 days) when upstream omits or returns an invalid `expires_at`. */
export const HUMANITY_FALLBACK_TTL_MS = 90 * 24 * 60 * 60 * 1000;

const API_BASE_URLS = {
  production: "https://api.humanity.org",
  sandbox: "https://api.sandbox.humanity.org",
} as const;

export class HumanityError extends Error {
  readonly statusCode: number;
  readonly code?: string;
  readonly details?: Record<string, unknown>;

  constructor(
    statusCode: number,
    message: string,
    opts?: { code?: string; details?: Record<string, unknown> }
  ) {
    super(message);
    this.name = "HumanityError";
    this.statusCode = statusCode;
    this.code = opts?.code;
    this.details = opts?.details;
  }
}

export interface HumanityConfig {
  configured: boolean;
  clientId: string;
  redirectUri: string;
  environment: "production" | "sandbox";
  baseUrl: string;
  clientSecret?: string;
  publicKey?: string;
  acceptIsHumanFallback: boolean;
}

export function getHumanityConfig(): HumanityConfig {
  const clientId = (process.env.HUMANITY_CLIENT_ID || "").trim();
  const redirectUri = (
    process.env.HUMANITY_REDIRECT_URI || DEFAULT_REDIRECT_URI
  ).trim();
  const rawEnv = (process.env.HUMANITY_ENVIRONMENT || "production")
    .trim()
    .toLowerCase();
  const environment: "production" | "sandbox" =
    rawEnv === "sandbox" ? "sandbox" : "production";
  const baseUrl = API_BASE_URLS[environment];
  const clientSecret =
    (process.env.HUMANITY_CLIENT_SECRET || "").trim() || undefined;
  const publicKey =
    (process.env.HUMANITY_PUBLIC_KEY || "").trim() || undefined;
  const acceptIsHumanFallback =
    (process.env.HUMANITY_ACCEPT_IS_HUMAN || "").trim().toLowerCase() ===
    "true";

  return {
    configured: Boolean(clientId),
    clientId,
    redirectUri,
    environment,
    baseUrl,
    clientSecret,
    publicKey,
    acceptIsHumanFallback,
  };
}

export function isHumanityConfigured(): boolean {
  return getHumanityConfig().configured;
}

export function isHumanityVerificationExpired(
  user?: {
    humanityVerified?: boolean | null;
    humanityExpiresAt?: Date | string | null;
  } | null,
  nowMs = Date.now()
): boolean {
  if (!user?.humanityVerified || !user.humanityExpiresAt) return false;
  const expiresMs =
    user.humanityExpiresAt instanceof Date
      ? user.humanityExpiresAt.getTime()
      : new Date(user.humanityExpiresAt).getTime();
  return !Number.isFinite(expiresMs) || expiresMs <= nowMs;
}

export function hasActiveHumanityVerification(
  user?: {
    humanityVerified?: boolean | null;
    humanityExpiresAt?: Date | string | null;
  } | null,
  nowMs = Date.now()
): boolean {
  if (!user?.humanityVerified) return false;
  if (user.humanityExpiresAt) {
    const expiresMs =
      user.humanityExpiresAt instanceof Date
        ? user.humanityExpiresAt.getTime()
        : new Date(user.humanityExpiresAt).getTime();
    if (!Number.isFinite(expiresMs) || expiresMs <= nowMs) {
      return false;
    }
  }
  return true;
}

export function sanitizeReturnToPath(raw?: string | null): string {
  const trimmed = (raw || "").trim();
  if (!trimmed || !trimmed.startsWith("/") || trimmed.startsWith("//")) {
    return "/profile";
  }
  if (/[\r\n\0\\]/.test(trimmed) || trimmed.length > 512) {
    return "/profile";
  }
  try {
    const parsed = new URL(trimmed, "https://www.commentprotocol.com");
    if (parsed.origin !== "https://www.commentprotocol.com") {
      return "/profile";
    }
  } catch {
    return "/profile";
  }
  return trimmed;
}

function base64UrlEncode(input: Buffer): string {
  return input
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function generateRandomToken(byteLength = 32): string {
  return base64UrlEncode(randomBytes(byteLength));
}

function generateCodeVerifier(length = 64): string {
  const byteLength = Math.ceil((length * 3) / 4);
  return base64UrlEncode(randomBytes(byteLength)).substring(0, length);
}

export function deriveCodeChallenge(verifier: string): string {
  return base64UrlEncode(createHash("sha256").update(verifier).digest());
}

function safeCompareState(expected: string, received: string): boolean {
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(received, "utf8");
  if (a.length !== b.length || a.length === 0) return false;
  return timingSafeEqual(a, b);
}

function isPresetPassing(
  entry?: { value?: unknown; status?: string } | null
): boolean {
  if (!entry || entry.value !== true) return false;
  if (!entry.status) return true;
  const s = entry.status.toLowerCase();
  return s === "active" || s === "valid";
}

async function fetchJsonWithTimeout<T>(
  url: string,
  init: RequestInit
): Promise<{ ok: boolean; status: number; data: T | null; errorText?: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), HTTP_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      ...init,
      redirect: "error",
      signal: controller.signal,
    });
    const text = await res.text();
    let parsed: T | null = null;
    try {
      parsed = text ? (JSON.parse(text) as T) : null;
    } catch {
      parsed = null;
    }
    return {
      ok: res.ok,
      status: res.status,
      data: parsed,
      errorText: !res.ok ? text.slice(0, 300) : undefined,
    };
  } catch (err) {
    if (err instanceof HumanityError) throw err;
    throw new HumanityError(
      503,
      "Unable to reach Humanity Protocol right now. Please try again shortly.",
      { code: "HUMANITY_UPSTREAM_UNREACHABLE" }
    );
  } finally {
    clearTimeout(timer);
  }
}

function extractJwtNonce(token?: string): string | null {
  if (typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const rawPayload = parts[1];
    const pad =
      rawPayload.length % 4 === 0
        ? ""
        : "=".repeat(4 - (rawPayload.length % 4));
    const decoded = Buffer.from(
      rawPayload.replace(/-/g, "+").replace(/_/g, "/") + pad,
      "base64"
    ).toString("utf8");
    const parsed: unknown = JSON.parse(decoded);
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return null;
    }
    const nonce = (parsed as Record<string, unknown>).nonce;
    return typeof nonce === "string" && nonce.trim() ? nonce.trim() : null;
  } catch {
    return null;
  }
}

export async function startHumanityVerification(
  userId: string,
  returnTo?: string
): Promise<{
  authorizeUrl: string;
  environment: "production" | "sandbox";
  redirectUri: string;
}> {
  const cfg = getHumanityConfig();
  if (!cfg.configured) {
    throw new HumanityError(
      503,
      "Humanity Protocol verification is not configured on this server yet.",
      { code: "HUMANITY_NOT_CONFIGURED" }
    );
  }

  const state = generateRandomToken(24);
  const nonce = generateRandomToken(24);
  const codeVerifier = generateCodeVerifier(64);
  const codeChallenge = deriveCodeChallenge(codeVerifier);

  const authorizeUrl = new URL(`${cfg.baseUrl}/oauth/authorize`);
  authorizeUrl.searchParams.set("client_id", cfg.clientId);
  authorizeUrl.searchParams.set("redirect_uri", cfg.redirectUri);
  authorizeUrl.searchParams.set("response_type", "code");
  authorizeUrl.searchParams.set("scope", DEFAULT_SCOPES.join(" "));
  authorizeUrl.searchParams.set("code_challenge", codeChallenge);
  authorizeUrl.searchParams.set("code_challenge_method", "S256");
  authorizeUrl.searchParams.set("state", state);
  authorizeUrl.searchParams.set("nonce", nonce);

  const now = new Date();
  const expiresAt = new Date(now.getTime() + OAUTH_STATE_TTL_MS);
  const safeReturnTo = sanitizeReturnToPath(returnTo);

  await prisma.humanityOAuthState
    .deleteMany({
      where: {
        OR: [{ expiresAt: { lt: now } }, { userId }],
      },
    })
    .catch(() => undefined);

  await prisma.humanityOAuthState.create({
    data: {
      state,
      userId,
      codeVerifier,
      nonce,
      returnTo: safeReturnTo,
      expiresAt,
    },
  });

  return {
    authorizeUrl: authorizeUrl.toString(),
    environment: cfg.environment,
    redirectUri: cfg.redirectUri,
  };
}

export interface CompleteHumanityVerificationResult {
  ok: true;
  humanityVerified: true;
  palmVerified: boolean;
  isHuman: boolean;
  verifiedAt: string;
  expiresAt: string;
  returnTo: string;
}

interface HumanityTokenApiResponse {
  access_token?: string;
  id_token?: string;
  nonce?: string;
  app_scoped_user_id?: string;
  human_id?: string;
  error?: string;
  error_description?: string;
  message?: string;
}

interface HumanityPresetApiEntry {
  preset?: string;
  value?: unknown;
  status?: string;
  expires_at?: string;
  verified_at?: string;
}

interface HumanityBatchPresetApiResponse {
  results?: HumanityPresetApiEntry[];
  errors?: Array<{
    preset?: string;
    error?: { error?: string; error_description?: string };
  }>;
}

export async function completeHumanityVerification(
  userId: string,
  params: { code: string; state: string }
): Promise<CompleteHumanityVerificationResult> {
  const cfg = getHumanityConfig();
  if (!cfg.configured) {
    throw new HumanityError(
      503,
      "Humanity Protocol verification is not configured on this server yet.",
      { code: "HUMANITY_NOT_CONFIGURED" }
    );
  }

  const cleanCode = (params.code || "").trim();
  const cleanState = (params.state || "").trim();
  if (!cleanCode || !cleanState) {
    throw new HumanityError(400, "Missing authorization code or state.", {
      code: "HUMANITY_MISSING_PARAMS",
    });
  }

  const savedState = await prisma.humanityOAuthState.findUnique({
    where: { state: cleanState },
  });

  if (
    !savedState ||
    savedState.userId !== userId ||
    !safeCompareState(savedState.state, cleanState)
  ) {
    throw new HumanityError(
      400,
      "Invalid or expired verification session. Please restart Humanity Protocol verification.",
      { code: "HUMANITY_INVALID_STATE" }
    );
  }

  if (savedState.expiresAt.getTime() <= Date.now()) {
    await prisma.humanityOAuthState
      .deleteMany({ where: { state: cleanState } })
      .catch(() => undefined);
    throw new HumanityError(
      400,
      "Your Humanity Protocol verification session expired. Please try again.",
      { code: "HUMANITY_STATE_EXPIRED" }
    );
  }

  // Atomically consume the one-time OAuth state so concurrent/replayed callbacks cannot succeed twice.
  const consumed = await prisma.humanityOAuthState.deleteMany({
    where: { state: cleanState, userId },
  });
  if (consumed.count !== 1) {
    throw new HumanityError(
      400,
      "This verification session has already been used. Please start a new scan if needed.",
      { code: "HUMANITY_STATE_CONSUMED" }
    );
  }

  const tokenBody: Record<string, string> = {
    grant_type: "authorization_code",
    code: cleanCode,
    code_verifier: savedState.codeVerifier,
    redirect_uri: cfg.redirectUri,
    client_id: cfg.clientId,
  };
  if (cfg.clientSecret) {
    tokenBody.client_secret = cfg.clientSecret;
  }

  const tokenRes = await fetchJsonWithTimeout<HumanityTokenApiResponse>(
    `${cfg.baseUrl}/oauth/token`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(tokenBody),
    }
  );

  if (!tokenRes.ok || !tokenRes.data?.access_token) {
    const msg =
      tokenRes.data?.error_description ||
      tokenRes.data?.message ||
      tokenRes.data?.error ||
      `Failed to exchange Humanity Protocol authorization code (${tokenRes.status}).`;
    throw new HumanityError(400, msg, { code: "HUMANITY_TOKEN_EXCHANGE_FAILED" });
  }

  const accessToken = tokenRes.data.access_token;
  const appScopedUserId = (tokenRes.data.app_scoped_user_id || "").trim();
  const humanId = (tokenRes.data.human_id || "").trim() || null;
  const receivedNonce =
    (typeof tokenRes.data.nonce === "string" && tokenRes.data.nonce.trim()
      ? tokenRes.data.nonce.trim()
      : null) ??
    extractJwtNonce(tokenRes.data.id_token) ??
    extractJwtNonce(accessToken);

  let palmVerified = false;
  let isHuman = false;
  let expiresAtDate: Date | null = null;

  try {
    if (
      savedState.nonce &&
      receivedNonce &&
      !safeCompareState(savedState.nonce, receivedNonce)
    ) {
      throw new HumanityError(
        400,
        "Invalid verification nonce. Please restart Humanity Protocol verification.",
        { code: "HUMANITY_NONCE_MISMATCH" }
      );
    }

    if (!appScopedUserId) {
      throw new HumanityError(
        400,
        "Humanity Protocol response is missing a unique app-scoped user identifier.",
        { code: "HUMANITY_MISSING_APP_SCOPED_USER_ID" }
      );
    }

    const batchRes = await fetchJsonWithTimeout<HumanityBatchPresetApiResponse>(
      `${cfg.baseUrl}/v2/presets/batch`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({ presets: ["palm_verified", "is_human"] }),
      }
    );

    if (!batchRes.ok) {
      throw new HumanityError(
        400,
        `Unable to verify Humanity Protocol hand scan status (${batchRes.status}).`,
        { code: "HUMANITY_PRESETS_FAILED" }
      );
    }

    const results = Array.isArray(batchRes.data?.results)
      ? batchRes.data!.results
      : [];
    const palmEntry = results.find(
      (r) => r.preset === "palm_verified" || r.preset === "palmVerified"
    );
    const humanEntry = results.find(
      (r) => r.preset === "is_human" || r.preset === "isHuman"
    );

    palmVerified = isPresetPassing(palmEntry);
    isHuman = isPresetPassing(humanEntry);

    const expiryCandidate = palmVerified
      ? palmEntry?.expires_at || humanEntry?.expires_at
      : cfg.acceptIsHumanFallback && isHuman
        ? humanEntry?.expires_at
        : undefined;
    if (expiryCandidate) {
      const parsed = new Date(expiryCandidate);
      if (Number.isFinite(parsed.getTime())) {
        expiresAtDate = parsed;
      }
    }
  } finally {
    // Best-effort revoke temporary OAuth access token immediately after preset verification.
    const revokeBody: Record<string, string> = {
      token: accessToken,
      token_type_hint: "access_token",
      client_id: cfg.clientId,
    };
    if (cfg.clientSecret) {
      revokeBody.client_secret = cfg.clientSecret;
    }
    await fetchJsonWithTimeout(`${cfg.baseUrl}/oauth/revoke`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(revokeBody),
    }).catch(() => undefined);
  }

  const passed = palmVerified || (cfg.acceptIsHumanFallback && isHuman);
  if (!passed) {
    throw new HumanityError(
      403,
      "Hand scan verification is not complete on your Humanity Protocol account yet. Complete your palm scan in the Humanity app, then retry.",
      {
        code: "HUMANITY_PALM_NOT_VERIFIED",
        details: { palmVerified, isHuman },
      }
    );
  }

  const now = new Date();
  if (expiresAtDate && expiresAtDate.getTime() <= now.getTime()) {
    throw new HumanityError(
      403,
      "Your Humanity Protocol verification credential has expired. Renew your palm scan in the Humanity app, then retry.",
      {
        code: "HUMANITY_CREDENTIAL_EXPIRED",
        details: { palmVerified, isHuman },
      }
    );
  }

  const effectiveExpiresAt =
    expiresAtDate ?? new Date(now.getTime() + HUMANITY_FALLBACK_TTL_MS);

  const [existingOwner, currentUser] = await Promise.all([
    prisma.user.findUnique({
      where: { humanityAppScopedUserId: appScopedUserId },
      select: { id: true },
    }),
    prisma.user.findUnique({
      where: { id: userId },
      select: { humanityTier: true, humanityAppScopedUserId: true },
    }),
  ]);

  if (existingOwner && existingOwner.id !== userId) {
    throw new HumanityError(
      409,
      "This Humanity Protocol palm scan is already linked to another account.",
      { code: "HUMANITY_ALREADY_LINKED" }
    );
  }

  // M-V4-16: Prevent overwriting an already-bound Humanity Protocol identity with a different one
  // (closes credential churn / Sybil recycling across accounts).
  if (
    currentUser?.humanityAppScopedUserId &&
    currentUser.humanityAppScopedUserId !== appScopedUserId
  ) {
    throw new HumanityError(
      409,
      "Your account is already verified with a different Humanity Protocol identity.",
      { code: "HUMANITY_IDENTITY_IMMUTABLE" }
    );
  }

  const nextTier = Math.max(
    currentUser?.humanityTier ?? 0,
    HUMANITY_TIER_VERIFIED_HUMAN
  );

  try {
    await prisma.user.update({
      where: { id: userId },
      data: {
        humanityVerified: true,
        humanityVerifiedAt: now,
        humanityExpiresAt: effectiveExpiresAt,
        humanityAppScopedUserId: appScopedUserId,
        ...(humanId ? { humanityHumanId: humanId } : {}),
        humanityTier: nextTier,
      },
    });
  } catch (err: unknown) {
    if (
      typeof err === "object" &&
      err !== null &&
      "code" in err &&
      (err as { code?: unknown }).code === "P2002"
    ) {
      throw new HumanityError(
        409,
        "This Humanity Protocol palm scan is already linked to another account.",
        { code: "HUMANITY_ALREADY_LINKED" }
      );
    }
    throw err;
  }

  return {
    ok: true,
    humanityVerified: true,
    palmVerified,
    isHuman,
    verifiedAt: now.toISOString(),
    expiresAt: effectiveExpiresAt.toISOString(),
    returnTo: sanitizeReturnToPath(savedState.returnTo),
  };
}
