import { timingSafeEqual } from "node:crypto";

/** Secrets accepted for `/api/cron/*` (Vercel sends CRON_SECRET). */
export function getCronSecrets(): string[] {
  const raw = [process.env.CRON_SECRET, process.env.COMMITTER_CRON_SECRET];
  return raw.map((s) => s?.trim()).filter((s): s is string => Boolean(s));
}

function timingSafeStringEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

/** Returns true when the request bearer token matches a configured cron secret. */
export function verifyCronBearer(authHeader: string | null): boolean {
  const secrets = getCronSecrets();
  if (secrets.length === 0) return false;
  const token = authHeader?.replace(/^Bearer\s+/i, "").trim();
  if (!token) return false;
  return secrets.some((secret) => timingSafeStringEqual(token, secret));
}

export function cronAuthFailureResponse(): Response {
  return Response.json({ error: "Unauthorized" }, { status: 401 });
}

export function cronNotConfiguredResponse(): Response {
  return Response.json({ error: "Cron secret not configured" }, { status: 503 });
}
