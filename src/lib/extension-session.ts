import { createHmac, timingSafeEqual } from "node:crypto";

const TOKEN_PREFIX = "ext_v1.";
const DEFAULT_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
export const EXT_SESSION_POP_DOMAIN = "COMMENT_PROTOCOL_EXT_SESSION_V1";
export const EXT_SESSION_POP_WINDOW_MS = 5 * 60 * 1000; // ±5 minutes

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

export type ExtensionSessionPayload = {
  v: 1;
  uid: string;
  did: string;
  epk: string;
  iat: number;
  exp: number;
};

function getSigningSecret(): string | null {
  const s =
    process.env.EXTENSION_SESSION_SECRET?.trim() ||
    process.env.PRIVY_APP_SECRET?.trim() ||
    "";
  return s.length >= 16 ? s : null;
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
  ttlMs?: number;
}): { token: string; expiresAt: string } {
  const secret = getSigningSecret();
  if (!secret) {
    throw new Error("Extension session signing secret is not configured.");
  }
  const now = Date.now();
  const exp = now + (input.ttlMs ?? DEFAULT_TTL_MS);
  const payload: ExtensionSessionPayload = {
    v: 1,
    uid: input.userId,
    did: input.privyDid,
    epk: input.extPubkey,
    iat: now,
    exp,
  };
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = hmacSign(secret, encoded);
  return {
    token: `${TOKEN_PREFIX}${encoded}.${sig}`,
    expiresAt: new Date(exp).toISOString(),
  };
}

export function verifyExtensionSessionBearer(
  authorization: string | null
): ExtensionSessionPayload | null {
  if (!authorization) return null;
  const m = /^Bearer\s+(.+)$/i.exec(authorization.trim());
  const raw = m?.[1]?.trim();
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
      parsed.exp <= Date.now()
    ) {
      return null;
    }
    return parsed as ExtensionSessionPayload;
  } catch {
    return null;
  }
}
