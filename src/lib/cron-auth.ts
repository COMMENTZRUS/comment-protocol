import { createHash, timingSafeEqual } from "node:crypto";

/** Secrets accepted for `/api/cron/*` (Vercel sends CRON_SECRET). */
export function getCronSecrets(): string[] {
  const raw = [process.env.CRON_SECRET, process.env.COMMITTER_CRON_SECRET];
  return raw.map((s) => s?.trim()).filter((s): s is string => Boolean(s));
}

function sha256Digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function timingSafeStringEqual(a: string, b: string): boolean {
  return timingSafeEqual(sha256Digest(a), sha256Digest(b));
}

/** Returns true when the request bearer token matches a configured cron secret. */
export function verifyCronBearer(authHeader: string | null): boolean {
  const secrets = getCronSecrets();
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

export function cronAuthFailureResponse(): Response {
  return Response.json({ error: "Unauthorized" }, { status: 401 });
}

export function cronNotConfiguredResponse(): Response {
  return Response.json({ error: "Cron secret not configured" }, { status: 503 });
}
