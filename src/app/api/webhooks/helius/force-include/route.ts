import { createHash, timingSafeEqual } from "node:crypto";
import bs58 from "bs58";
import { NextResponse } from "next/server";
import { SOLANA_MEMO_PROGRAM_ID } from "@/lib/protocol/committer";
import { ingestForceIncludeTxSignature } from "@/lib/protocol/force-include";
import {
  PayloadTooLargeError,
  readRequestTextWithLimit,
} from "@/lib/protocol/request-body";
import { redactRpcError } from "@/lib/protocol/rpc";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const MAX_WEBHOOK_BODY_BYTES = 1_048_576; // 1 MiB
const MAX_EVENTS_TO_SCAN = 250;
const MAX_UNIQUE_SIGNATURES = 30;
const WEBHOOK_CONCURRENCY = 5;
const WEBHOOK_SOFT_BUDGET_MS = 25_000;
const BASE58_SIG_RE = /^[1-9A-HJ-NP-Za-km-z]{64,96}$/;

function isValidSolanaSignature(sig: string): boolean {
  if (!BASE58_SIG_RE.test(sig)) return false;
  try {
    return bs58.decode(sig).length === 64;
  } catch {
    return false;
  }
}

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

/**
 * When a Helius webhook event exposes instruction or account arrays (Enhanced or Raw),
 * verify it actually references `SOLANA_MEMO_PROGRAM_ID` before spending an RPC fetch (H-V4-02).
 * Minimal payloads lacking instruction/account metadata pass through for normal verification.
 */
function eventTouchesMemoProgramIfInspectable(ev: Record<string, unknown>): boolean {
  let hasInspectableMetadata = false;

  // Helius Enhanced: instructions[].programId & instructions[].innerInstructions[].programId
  if (Array.isArray(ev.instructions) && ev.instructions.length > 0) {
    hasInspectableMetadata = true;
    for (const rawIx of ev.instructions) {
      if (!rawIx || typeof rawIx !== "object") continue;
      const ix = rawIx as {
        programId?: unknown;
        innerInstructions?: Array<{ programId?: unknown }>;
      };
      if (ix.programId === SOLANA_MEMO_PROGRAM_ID) return true;
      if (Array.isArray(ix.innerInstructions)) {
        for (const inner of ix.innerInstructions) {
          if (inner && inner.programId === SOLANA_MEMO_PROGRAM_ID) return true;
        }
      }
    }
  }

  // Helius Enhanced: accountData[].account
  if (Array.isArray(ev.accountData) && ev.accountData.length > 0) {
    hasInspectableMetadata = true;
    for (const entry of ev.accountData) {
      if (
        entry &&
        typeof entry === "object" &&
        (entry as { account?: unknown }).account === SOLANA_MEMO_PROGRAM_ID
      ) {
        return true;
      }
    }
  }

  // Helius Raw: transaction.message.accountKeys & meta.loadedAddresses
  if (ev.transaction && typeof ev.transaction === "object" && !Array.isArray(ev.transaction)) {
    const txObj = ev.transaction as {
      message?: { accountKeys?: unknown[] };
    };
    const accountKeys = txObj.message?.accountKeys;
    if (Array.isArray(accountKeys) && accountKeys.length > 0) {
      hasInspectableMetadata = true;
      for (const k of accountKeys) {
        if (k === SOLANA_MEMO_PROGRAM_ID) return true;
        if (
          k &&
          typeof k === "object" &&
          (k as { pubkey?: unknown }).pubkey === SOLANA_MEMO_PROGRAM_ID
        ) {
          return true;
        }
      }
    }
  }

  if (ev.meta && typeof ev.meta === "object" && !Array.isArray(ev.meta)) {
    const loaded = (ev.meta as { loadedAddresses?: { writable?: unknown[]; readonly?: unknown[] } })
      .loadedAddresses;
    const allLoaded = [
      ...(Array.isArray(loaded?.writable) ? loaded.writable : []),
      ...(Array.isArray(loaded?.readonly) ? loaded.readonly : []),
    ];
    if (allLoaded.length > 0) {
      hasInspectableMetadata = true;
      if (allLoaded.includes(SOLANA_MEMO_PROGRAM_ID)) return true;
    }
  }

  return !hasInspectableMetadata;
}

function extractConfirmedSignatures(events: unknown[]): {
  signatures: string[];
  filteredOut: number;
  cappedOverflow: number;
} {
  const seen = new Set<string>();
  const validUnique: string[] = [];
  let filteredOut = 0;

  for (const rawEvent of events.slice(0, MAX_EVENTS_TO_SCAN)) {
    if (!rawEvent || typeof rawEvent !== "object" || Array.isArray(rawEvent)) {
      filteredOut += 1;
      continue;
    }
    const ev = rawEvent as Record<string, unknown>;

    // Skip transactions that failed on-chain (Enhanced or Raw webhook formats).
    if (ev.transactionError != null) {
      filteredOut += 1;
      continue;
    }
    const meta =
      ev.meta && typeof ev.meta === "object" && !Array.isArray(ev.meta)
        ? (ev.meta as Record<string, unknown>)
        : null;
    if (meta && meta.err != null) {
      filteredOut += 1;
      continue;
    }

    // Pre-filter events exposing instructions/accounts to those touching SPL Memo v2 (H-V4-02).
    if (!eventTouchesMemoProgramIfInspectable(ev)) {
      filteredOut += 1;
      continue;
    }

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

    if (!sig || !isValidSolanaSignature(sig) || seen.has(sig)) continue;
    seen.add(sig);
    validUnique.push(sig);
  }

  const cappedOverflow = Math.max(0, validUnique.length - MAX_UNIQUE_SIGNATURES);
  return {
    signatures: validUnique.slice(0, MAX_UNIQUE_SIGNATURES),
    filteredOut,
    cappedOverflow,
  };
}

function isNonRetryableIngestError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (
    err.name === "PermanentValidationError" ||
    err.name === "DuplicateCommentError" ||
    err.name === "WalletOwnershipError" ||
    (err as { permanent?: unknown }).permanent === true
  ) {
    return true;
  }
  const msg = err.message;
  return (
    msg.includes("Invalid Solana transaction signature") ||
    msg.includes("Solana transaction failed on-chain") ||
    msg.includes("does not reference the force-include inbox")
  );
}

/**
 * POST /api/webhooks/helius/force-include
 *
 * Real-time Helius webhook listener for Solana SPL Memo v2 Force-Include transactions.
 * Verifies `Authorization: Bearer ${HELIUS_WEBHOOK_SECRET}` in constant time (fail-closed
 * 503 when unset, 401 when missing/invalid), streams body with strict byte cap, pre-filters
 * non-memo txs, processes unique signatures with bounded concurrency under a 25s soft wall-clock
 * budget, and returns HTTP 503 on any retryable failure so Helius retries cleanly (H-V4-02, M-V4-06).
 */
export async function POST(req: Request) {
  const ip = getClientIp(req);
  const ipRl = await checkRateLimit(`webhook:helius:fi:ip:${ip}`, 180, 60);
  if (!ipRl.allowed) {
    return rateLimitResponse(ipRl.retryAfterSeconds);
  }

  const secret = process.env.HELIUS_WEBHOOK_SECRET?.trim();
  if (!secret) {
    return NextResponse.json(
      { error: "Helius webhook secret not configured" },
      { status: 503 },
    );
  }

  if (!verifyHeliusWebhookBearer(req.headers.get("authorization"), secret)) {
    const authFailRl = await checkRateLimit(`webhook:helius:fi:authfail:${ip}`, 20, 60);
    if (!authFailRl.allowed) {
      return rateLimitResponse(authFailRl.retryAfterSeconds);
    }
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let events: unknown[];
  try {
    const rawText = await readRequestTextWithLimit(req, MAX_WEBHOOK_BODY_BYTES);
    const parsed = JSON.parse(rawText) as unknown;
    if (Array.isArray(parsed)) {
      events = parsed;
    } else if (parsed && typeof parsed === "object") {
      events = [parsed];
    } else {
      return NextResponse.json({ error: "Invalid webhook payload" }, { status: 400 });
    }
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      return NextResponse.json({ error: "Request body too large" }, { status: 413 });
    }
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const { signatures, filteredOut, cappedOverflow } = extractConfirmedSignatures(events);
  const ingestedComments: string[] = [];
  const ingestedVotes: string[] = [];
  const errors: Array<{ signature: string; error: string }> = [];
  let processed = 0;
  let skipped = 0;
  let transientFailures = 0;
  let retryableErrors = 0;
  let budgetDeferred = 0;

  const startedAt = Date.now();
  let nextIdx = 0;

  const worker = async () => {
    while (true) {
      const idx = nextIdx;
      if (idx >= signatures.length) return;
      nextIdx += 1;

      if (Date.now() - startedAt >= WEBHOOK_SOFT_BUDGET_MS) {
        budgetDeferred += 1;
        continue;
      }

      const sig = signatures[idx];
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
        if (!isNonRetryableIngestError(err)) {
          retryableErrors += 1;
        }
        console.warn(
          `[helius-webhook] force-include ingest failed for ${sig}: ${redacted}`,
        );
      }
    }
  };

  const workerCount = Math.min(WEBHOOK_CONCURRENCY, signatures.length);
  if (workerCount > 0) {
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
  }

  const hasRetryableFailure =
    transientFailures > 0 || retryableErrors > 0 || budgetDeferred > 0;

  return NextResponse.json(
    {
      ok: !hasRetryableFailure,
      retryable: hasRetryableFailure,
      received: events.length,
      filteredOut,
      cappedOverflow,
      uniqueSignatures: signatures.length,
      processed,
      budgetDeferred,
      ingestedComments,
      ingestedVotes,
      skipped,
      transientFailures,
      errors,
    },
    { status: hasRetryableFailure ? 503 : 200 },
  );
}
