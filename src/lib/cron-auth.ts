import { createHash, timingSafeEqual } from "node:crypto";

export const MIN_PROD_SECRET_LENGTH = 24;

function isAcceptableSecret(secret: string): boolean {
  if (!secret) return false;
  if (process.env.NODE_ENV === "production") {
    return secret.length >= MIN_PROD_SECRET_LENGTH;
  }
  return true;
}

function collectValidSecrets(raw: Array<string | undefined>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const trimmed = item?.trim();
    if (!trimmed || !isAcceptableSecret(trimmed) || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/** Secrets accepted for `/api/cron/*` (Vercel sends CRON_SECRET). */
export function getCronSecrets(): string[] {
  return collectValidSecrets([
    process.env.CRON_SECRET,
    process.env.COMMITTER_CRON_SECRET,
  ]);
}

/**
 * Secrets accepted for privileged admin operational endpoints (`/api/admin/*`).
 * Prefers dedicated `PROTOCOL_ADMIN_SECRET` — once configured (non-empty), fails closed
 * to ONLY `PROTOCOL_ADMIN_SECRET` (never falling back to `CRON_SECRET`).
 * Falls back to `CRON_SECRET` only while `PROTOCOL_ADMIN_SECRET` is unset.
 */
export function getAdminSecrets(): string[] {
  const dedicated = process.env.PROTOCOL_ADMIN_SECRET?.trim();
  if (dedicated) {
    return collectValidSecrets([dedicated]);
  }
  return collectValidSecrets([process.env.CRON_SECRET]);
}

function sha256Digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function timingSafeStringEqual(a: string, b: string): boolean {
  return timingSafeEqual(sha256Digest(a), sha256Digest(b));
}

function verifyBearerAgainstSecrets(
  authHeader: string | null,
  secrets: string[],
): boolean {
  if (secrets.length === 0 || !authHeader) return false;
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  const token = match?.[1]?.trim();
  if (!token) return false;
  let matched = false;
  for (const secret of secrets) {
    if (timingSafeStringEqual(token, secret)) {
      matched = true;
    }
  }
  return matched;
}

/** Returns true when the request bearer token matches a configured cron secret. */
export function verifyCronBearer(authHeader: string | null): boolean {
  return verifyBearerAgainstSecrets(authHeader, getCronSecrets());
}

/** Returns true when the request bearer token matches a configured admin secret. */
export function verifyAdminBearer(authHeader: string | null): boolean {
  return verifyBearerAgainstSecrets(authHeader, getAdminSecrets());
}

export function cronAuthFailureResponse(): Response {
  return Response.json({ error: "Unauthorized" }, { status: 401 });
}

export function cronNotConfiguredResponse(): Response {
  return Response.json({ error: "Cron secret not configured" }, { status: 503 });
}

export function adminNotConfiguredResponse(): Response {
  return Response.json({ error: "Admin secret not configured" }, { status: 503 });
}
