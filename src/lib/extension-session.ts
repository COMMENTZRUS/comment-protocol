import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

const TOKEN_PREFIX = "ext_v1.";
export const EXT_SESSION_DEFAULT_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days
export const WEB_DELEGATED_SESSION_DEFAULT_TTL_SECONDS = 24 * 60 * 60; // 24 hours
const DEFAULT_TTL_MS = EXT_SESSION_DEFAULT_TTL_SECONDS * 1000;
export const EXT_SESSION_POP_DOMAIN = "COMMENT_PROTOCOL_EXT_SESSION_V1";
export const EXT_CODE_EXCHANGE_POP_DOMAIN = "COMMENT_PROTOCOL_EXT_CODE_EXCHANGE_V1";
export const EXT_SESSION_POP_WINDOW_MS = 5 * 60 * 1000; // ±5 minutes

let warnedPrivySecretFallback = false;

export function buildExtensionSessionPopMessage(input: {
  extPubkey: string;
  subject: string;
  timestamp: string;
  nonce: string;
}): string {
  return [
    EXT_SESSION_POP_DOMAIN,
    input.extPubkey,
    input.subject,
    input.timestamp,
    input.nonce,
  ].join("\n");
}

export function buildExtensionCodeExchangePopMessage(input: {
  code: string;
  extPubkey: string;
  state: string;
  timestamp: string;
  nonce: string;
}): string {
  return [
    EXT_CODE_EXCHANGE_POP_DOMAIN,
    input.code,
    input.extPubkey,
    input.state,
    input.timestamp,
    input.nonce,
  ].join("\n");
}

export type ExtensionSessionScope = "protocol";

export type ExtensionSessionPayload = {
  v: 1;
  uid: string;
  did: string;
  epk: string;
  iat: number;
  exp: number;
  scope?: ExtensionSessionScope;
  ver?: number;
  jti?: string;
};

function getSigningSecret(): string | null {
  const dedicated = process.env.EXTENSION_SESSION_SECRET?.trim();
  if (dedicated) {
    // Once EXTENSION_SESSION_SECRET is configured, never fall back to PRIVY_APP_SECRET.
    return dedicated.length >= 16 ? dedicated : null;
  }
  const fallback = process.env.PRIVY_APP_SECRET?.trim() || "";
  if (fallback.length >= 16) {
    if (!warnedPrivySecretFallback) {
      warnedPrivySecretFallback = true;
      console.warn(
        "[extension-session] EXTENSION_SESSION_SECRET is unset; falling back to PRIVY_APP_SECRET. Configure a dedicated EXTENSION_SESSION_SECRET."
      );
    }
    return fallback;
  }
  return null;
}

function hmacSign(secret: string, input: string): string {
  return createHmac("sha256", secret)
    .update(`cp-ext-session-v1:${input}`)
    .digest("base64url");
}

export function isExtensionSessionBearer(authorization: string | null): boolean {
  if (!authorization) return false;
  const m = /^Bearer\s+(.+)$/i.exec(authorization.trim());
  return Boolean(m?.[1]?.startsWith(TOKEN_PREFIX));
}

export function signExtensionSessionToken(input: {
  userId: string;
  privyDid: string;
  extPubkey: string;
  /** Session kind used for default TTL: "extension" (30d) vs "web" (24h). */
  sessionKind?: "extension" | "web";
  /** Token lifetime in seconds (preferred over ttlMs). */
  ttlSeconds?: number;
  /** Legacy token lifetime in milliseconds. */
  ttlMs?: number;
  /** Scope claim (always restricted to protocol signing actions). */
  scope?: ExtensionSessionScope;
  /** User's monotonic `extSessionVersion` for instant revocation on logout/reset. */
  ver?: number;
  /** Unique token identifier (auto-generated if omitted). */
  jti?: string;
}): { token: string; expiresAt: string; jti: string } {
  const secret = getSigningSecret();
  if (!secret) {
    throw new Error("Extension session signing secret is not configured.");
  }
  const now = Date.now();
  let ttlMs: number;
  if (
    typeof input.ttlSeconds === "number" &&
    Number.isFinite(input.ttlSeconds) &&
    input.ttlSeconds > 0
  ) {
    ttlMs = Math.trunc(input.ttlSeconds * 1000);
  } else if (
    typeof input.ttlMs === "number" &&
    Number.isFinite(input.ttlMs) &&
    input.ttlMs > 0
  ) {
    ttlMs = Math.trunc(input.ttlMs);
  } else if (input.sessionKind === "web") {
    ttlMs = WEB_DELEGATED_SESSION_DEFAULT_TTL_SECONDS * 1000;
  } else {
    ttlMs = DEFAULT_TTL_MS;
  }

  const exp = now + ttlMs;
  const ver =
    typeof input.ver === "number" && Number.isInteger(input.ver) && input.ver >= 0
      ? input.ver
      : 0;
  const jti = input.jti?.trim() || randomBytes(16).toString("hex");
  const scope: ExtensionSessionScope = input.scope ?? "protocol";

  const payload: ExtensionSessionPayload = {
    v: 1,
    uid: input.userId,
    did: input.privyDid,
    epk: input.extPubkey,
    iat: now,
    exp,
    scope,
    ver,
    jti,
  };
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = hmacSign(secret, encoded);
  return {
    token: `${TOKEN_PREFIX}${encoded}.${sig}`,
    expiresAt: new Date(exp).toISOString(),
    jti,
  };
}

export function verifyExtensionSessionToken(
  rawToken: string | null
): ExtensionSessionPayload | null {
  const raw = rawToken?.trim();
  if (!raw || !raw.startsWith(TOKEN_PREFIX)) return null;

  const secret = getSigningSecret();
  if (!secret) return null;

  const rest = raw.slice(TOKEN_PREFIX.length);
  const dot = rest.indexOf(".");
  if (dot <= 0 || dot === rest.length - 1) return null;

  const encoded = rest.slice(0, dot);
  const sig = rest.slice(dot + 1);
  const expected = hmacSign(secret, encoded);

  const a = Buffer.from(sig, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;

  try {
    const parsed = JSON.parse(
      Buffer.from(encoded, "base64url").toString("utf8")
    ) as Partial<ExtensionSessionPayload>;
    if (
      parsed.v !== 1 ||
      typeof parsed.uid !== "string" ||
      !parsed.uid ||
      typeof parsed.did !== "string" ||
      !parsed.did ||
      typeof parsed.epk !== "string" ||
      !parsed.epk ||
      typeof parsed.exp !== "number" ||
      !Number.isFinite(parsed.exp) ||
      parsed.exp <= Date.now()
    ) {
      return null;
    }
    if (parsed.scope !== undefined && parsed.scope !== "protocol") {
      return null;
    }
    if (
      parsed.ver !== undefined &&
      (typeof parsed.ver !== "number" || !Number.isInteger(parsed.ver) || parsed.ver < 0)
    ) {
      return null;
    }
    if (parsed.jti !== undefined && (typeof parsed.jti !== "string" || !parsed.jti)) {
      return null;
    }
    return parsed as ExtensionSessionPayload;
  } catch {
    return null;
  }
}

export function verifyExtensionSessionBearer(
  authorization: string | null
): ExtensionSessionPayload | null {
  if (!authorization) return null;
  const m = /^Bearer\s+(.+)$/i.exec(authorization.trim());
  const raw = m?.[1]?.trim() ?? null;
  return verifyExtensionSessionToken(raw);
}
