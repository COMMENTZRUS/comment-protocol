import { createHash, timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { ingestForceIncludeTxSignature } from "@/lib/protocol/force-include";
import { redactRpcError } from "@/lib/protocol/rpc";

export const dynamic = "force-dynamic";

const MAX_WEBHOOK_BODY_BYTES = 1_048_576; // 1 MiB
const MAX_EVENTS_PER_BATCH = 100;
const BASE58_SIG_RE = /^[1-9A-HJ-NP-Za-km-z]{64,96}$/;

function sha256Digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function verifyHeliusWebhookBearer(
  authHeader: string | null,
  expectedSecret: string,
): boolean {
  if (!authHeader) return false;
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  const token = match?.[1]?.trim();
  if (!token) return false;
  return timingSafeEqual(sha256Digest(token), sha256Digest(expectedSecret));
}

function extractConfirmedSignatures(events: unknown[]): string[] {
  const seen = new Set<string>();
  const signatures: string[] = [];

  for (const rawEvent of events.slice(0, MAX_EVENTS_PER_BATCH)) {
    if (!rawEvent || typeof rawEvent !== "object" || Array.isArray(rawEvent)) {
      continue;
    }
    const ev = rawEvent as Record<string, unknown>;

    // Skip transactions that failed on-chain (Enhanced or Raw webhook formats).
    if (ev.transactionError != null) continue;
    const meta =
      ev.meta && typeof ev.meta === "object" && !Array.isArray(ev.meta)
        ? (ev.meta as Record<string, unknown>)
        : null;
    if (meta && meta.err != null) continue;

    let sig: string | null = null;

    // Helius Enhanced webhook payload: { signature: "<base58>", ... }
    if (typeof ev.signature === "string" && ev.signature.trim()) {
      sig = ev.signature.trim();
    } else if (
      ev.transaction &&
      typeof ev.transaction === "object" &&
      !Array.isArray(ev.transaction)
    ) {
      // Helius Raw webhook payload: { transaction: { signatures: ["<base58>", ...] }, meta: { err: null } }
      const txObj = ev.transaction as Record<string, unknown>;
      if (
        Array.isArray(txObj.signatures) &&
        typeof txObj.signatures[0] === "string" &&
        txObj.signatures[0].trim()
      ) {
        sig = txObj.signatures[0].trim();
      }
    }

    if (!sig || !BASE58_SIG_RE.test(sig) || seen.has(sig)) continue;
    seen.add(sig);
    signatures.push(sig);
  }

  return signatures;
}

/**
 * POST /api/webhooks/helius/force-include
 *
 * Real-time Helius webhook listener for Solana SPL Memo v2 Force-Include transactions.
 * Verifies `Authorization: Bearer ${HELIUS_WEBHOOK_SECRET}` in constant time (fail-closed
 * 503 when unset, 401 when missing/invalid) and idempotently ingests each confirmed tx
 * signature via `ingestForceIncludeTxSignature`. The periodic `scanRecentForceIncludeMemos`
 * cron remains active as a reconciliation backstop.
 */
export async function POST(req: Request) {
  const secret = process.env.HELIUS_WEBHOOK_SECRET?.trim();
  if (!secret) {
    return NextResponse.json(
      { error: "Helius webhook secret not configured" },
      { status: 503 },
    );
  }

  if (!verifyHeliusWebhookBearer(req.headers.get("authorization"), secret)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const contentLength = Number(req.headers.get("content-length") || "0");
  if (Number.isFinite(contentLength) && contentLength > MAX_WEBHOOK_BODY_BYTES) {
    return NextResponse.json({ error: "Request body too large" }, { status: 413 });
  }

  let events: unknown[];
  try {
    const rawText = await req.text();
    if (Buffer.byteLength(rawText, "utf8") > MAX_WEBHOOK_BODY_BYTES) {
      return NextResponse.json({ error: "Request body too large" }, { status: 413 });
    }
    const parsed = JSON.parse(rawText) as unknown;
    if (Array.isArray(parsed)) {
      events = parsed;
    } else if (parsed && typeof parsed === "object") {
      events = [parsed];
    } else {
      return NextResponse.json({ error: "Invalid webhook payload" }, { status: 400 });
    }
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const signatures = extractConfirmedSignatures(events);
  const ingestedComments: string[] = [];
  const ingestedVotes: string[] = [];
  const errors: Array<{ signature: string; error: string }> = [];
  let processed = 0;
  let skipped = 0;
  let transientFailures = 0;

  for (const sig of signatures) {
    try {
      const res = await ingestForceIncludeTxSignature(sig, {
        commitment: "confirmed",
      });
      processed += 1;
      ingestedComments.push(...res.ingestedComments);
      ingestedVotes.push(...res.ingestedVotes);
      skipped += res.skipped;
      transientFailures += res.transientFailures ?? 0;
    } catch (err) {
      const redacted = redactRpcError(err);
      errors.push({ signature: sig, error: redacted });
      console.warn(
        `[helius-webhook] force-include ingest failed for ${sig}: ${redacted}`,
      );
    }
  }

  return NextResponse.json({
    ok: true,
    received: events.length,
    uniqueSignatures: signatures.length,
    processed,
    ingestedComments,
    ingestedVotes,
    skipped,
    transientFailures,
    errors,
  });
}
