import { NextRequest, NextResponse } from "next/server";
import { getAuthedDbUser } from "@/lib/auth-user";
import { firstPartyCorsHeaders } from "@/lib/protocol/cors";
import {
  PayloadTooLargeError,
  readRequestTextWithLimit,
} from "@/lib/protocol/request-body";
import { redactRpcError } from "@/lib/protocol/rpc";
import { getSolanaRpcUrl } from "@/lib/solana-json-rpc";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";

const MAX_REQUEST_BYTES = 32 * 1024;
const MAX_UPSTREAM_RESPONSE_BYTES = 256 * 1024;
const MAX_SIG_STATUS_BATCH = 5;
const MAX_ENCODED_TX_LENGTH = 4096;

const BASE58_PUBKEY_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const BASE58_SIG_RE = /^[1-9A-HJ-NP-Za-km-z]{64,96}$/;
const VALID_COMMITMENTS = new Set(["processed", "confirmed", "finalized"]);
const VALID_ENCODINGS = new Set(["base64", "base64+zstd", "jsonParsed", "base58"]);

const ALLOWED_METHODS = new Set([
  "getLatestBlockhash",
  "getSignatureStatuses",
  "sendTransaction",
  "getAccountInfo",
  "getBalance",
  "getMinimumBalanceForRentExemption",
  "simulateTransaction",
  "getSlot",
  "getBlockHeight",
  "getEpochInfo",
  "isBlockhashValid",
]);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isAllowedSameOrigin(req: NextRequest): boolean {
  const secFetchSite = req.headers.get("sec-fetch-site")?.trim().toLowerCase();
  if (secFetchSite === "cross-site") return false;

  const originHeader = req.headers.get("origin")?.trim();
  if (!originHeader) return false;

  const fpHeaders = firstPartyCorsHeaders(originHeader) as Record<string, string>;
  if (fpHeaders["Access-Control-Allow-Origin"] === originHeader) {
    return true;
  }

  try {
    const parsedOrigin = new URL(originHeader);
    const reqHost = (
      req.headers.get("x-forwarded-host") ||
      req.headers.get("host") ||
      ""
    )
      .split(",")[0]
      ?.trim()
      .toLowerCase();
    if (!reqHost) return false;
    const isHttps = parsedOrigin.protocol === "https:";
    const isLocalDev =
      process.env.NODE_ENV !== "production" &&
      parsedOrigin.protocol === "http:" &&
      (parsedOrigin.hostname === "localhost" ||
        parsedOrigin.hostname === "127.0.0.1");
    return (isHttps || isLocalDev) && parsedOrigin.host.toLowerCase() === reqHost;
  } catch {
    return false;
  }
}

function validateOptionalCommitmentConfig(cfg: unknown): string | null {
  if (cfg === undefined) return null;
  if (!isPlainObject(cfg)) return "RPC config parameter must be an object.";
  if (
    cfg.commitment !== undefined &&
    (typeof cfg.commitment !== "string" || !VALID_COMMITMENTS.has(cfg.commitment))
  ) {
    return "Invalid commitment level.";
  }
  if (
    cfg.minContextSlot !== undefined &&
    (typeof cfg.minContextSlot !== "number" ||
      !Number.isInteger(cfg.minContextSlot) ||
      cfg.minContextSlot < 0)
  ) {
    return "Invalid minContextSlot.";
  }
  return null;
}

function validateMethodParams(
  method: string,
  params: unknown,
  isAuthed: boolean,
): { ok: true } | { ok: false; status: number; error: string } {
  if (method === "simulateTransaction" && !isAuthed) {
    return {
      ok: false,
      status: 403,
      error: "Authentication is required for simulateTransaction.",
    };
  }

  if (
    method === "getLatestBlockhash" ||
    method === "getSlot" ||
    method === "getBlockHeight" ||
    method === "getEpochInfo"
  ) {
    if (params === undefined) return { ok: true };
    if (!Array.isArray(params) || params.length > 1) {
      return { ok: false, status: 400, error: `Invalid params for ${method}.` };
    }
    const cfgErr = validateOptionalCommitmentConfig(params[0]);
    if (cfgErr) return { ok: false, status: 400, error: cfgErr };
    return { ok: true };
  }

  if (!Array.isArray(params) || params.length === 0 || params.length > 2) {
    return { ok: false, status: 400, error: `Invalid params for ${method}.` };
  }

  switch (method) {
    case "getSignatureStatuses": {
      const sigs = params[0];
      if (
        !Array.isArray(sigs) ||
        sigs.length === 0 ||
        sigs.length > MAX_SIG_STATUS_BATCH
      ) {
        return {
          ok: false,
          status: 400,
          error: `getSignatureStatuses requires 1–${MAX_SIG_STATUS_BATCH} signatures.`,
        };
      }
      for (const sig of sigs) {
        if (typeof sig !== "string" || !BASE58_SIG_RE.test(sig)) {
          return { ok: false, status: 400, error: "Invalid Solana signature format." };
        }
      }
      if (params[1] !== undefined) {
        if (!isPlainObject(params[1])) {
          return { ok: false, status: 400, error: "Invalid getSignatureStatuses config." };
        }
        if (params[1].searchTransactionHistory === true && !isAuthed) {
          return {
            ok: false,
            status: 403,
            error: "searchTransactionHistory requires authentication.",
          };
        }
        if (
          params[1].searchTransactionHistory !== undefined &&
          typeof params[1].searchTransactionHistory !== "boolean"
        ) {
          return {
            ok: false,
            status: 400,
            error: "Invalid searchTransactionHistory flag.",
          };
        }
      }
      return { ok: true };
    }

    case "getAccountInfo": {
      if (typeof params[0] !== "string" || !BASE58_PUBKEY_RE.test(params[0])) {
        return { ok: false, status: 400, error: "Invalid Solana account address." };
      }
      if (params[1] !== undefined) {
        if (!isPlainObject(params[1])) {
          return { ok: false, status: 400, error: "Invalid getAccountInfo config." };
        }
        const cfgErr = validateOptionalCommitmentConfig(params[1]);
        if (cfgErr) return { ok: false, status: 400, error: cfgErr };
        if (
          params[1].encoding !== undefined &&
          (typeof params[1].encoding !== "string" ||
            !VALID_ENCODINGS.has(params[1].encoding))
        ) {
          return { ok: false, status: 400, error: "Unsupported account encoding." };
        }
        if (params[1].dataSlice !== undefined) {
          if (!isPlainObject(params[1].dataSlice)) {
            return { ok: false, status: 400, error: "Invalid dataSlice." };
          }
          const { offset, length } = params[1].dataSlice;
          if (
            typeof offset !== "number" ||
            !Number.isInteger(offset) ||
            offset < 0 ||
            typeof length !== "number" ||
            !Number.isInteger(length) ||
            length < 0 ||
            length > 65_536
          ) {
            return { ok: false, status: 400, error: "Invalid dataSlice bounds." };
          }
        }
      }
      return { ok: true };
    }

    case "getBalance":
    case "isBlockhashValid": {
      if (typeof params[0] !== "string" || !BASE58_PUBKEY_RE.test(params[0])) {
        return { ok: false, status: 400, error: `Invalid base58 parameter for ${method}.` };
      }
      const cfgErr = validateOptionalCommitmentConfig(params[1]);
      if (cfgErr) return { ok: false, status: 400, error: cfgErr };
      return { ok: true };
    }

    case "getMinimumBalanceForRentExemption": {
      const dataLen = params[0];
      if (
        typeof dataLen !== "number" ||
        !Number.isInteger(dataLen) ||
        dataLen < 0 ||
        dataLen > 10 * 1024 * 1024
      ) {
        return { ok: false, status: 400, error: "Invalid rent exemption data length." };
      }
      const cfgErr = validateOptionalCommitmentConfig(params[1]);
      if (cfgErr) return { ok: false, status: 400, error: cfgErr };
      return { ok: true };
    }

    case "sendTransaction":
    case "simulateTransaction": {
      const encodedTx = params[0];
      if (
        typeof encodedTx !== "string" ||
        encodedTx.length < 16 ||
        encodedTx.length > MAX_ENCODED_TX_LENGTH
      ) {
        return { ok: false, status: 400, error: "Invalid encoded transaction payload." };
      }
      if (params[1] !== undefined) {
        if (!isPlainObject(params[1])) {
          return { ok: false, status: 400, error: `Invalid ${method} config.` };
        }
        if (
          params[1].maxRetries !== undefined &&
          (typeof params[1].maxRetries !== "number" ||
            !Number.isInteger(params[1].maxRetries) ||
            params[1].maxRetries < 0 ||
            params[1].maxRetries > 5)
        ) {
          return { ok: false, status: 400, error: "Invalid maxRetries (0–5)." };
        }
        if (method === "simulateTransaction" && params[1].accounts !== undefined) {
          if (!isPlainObject(params[1].accounts)) {
            return { ok: false, status: 400, error: "Invalid simulateTransaction accounts." };
          }
          const addrs = params[1].accounts.addresses;
          if (!Array.isArray(addrs) || addrs.length > 10) {
            return {
              ok: false,
              status: 400,
              error: "simulateTransaction accounts.addresses max 10.",
            };
          }
        }
      }
      return { ok: true };
    }

    default:
      return { ok: false, status: 403, error: `RPC method '${method}' is not allowed.` };
  }
}

async function readResponseTextWithLimit(
  res: Response,
  maxBytes: number,
): Promise<string | null> {
  const declared = Number(res.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > maxBytes) {
    try {
      await res.body?.cancel();
    } catch {
      /* ignore */
    }
    return null;
  }

  if (res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.from(value);
        total += buf.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          return null;
        }
        chunks.push(buf);
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        /* ignore */
      }
    }
    return Buffer.concat(chunks).toString("utf8");
  }

  const text = await res.text();
  if (Buffer.byteLength(text, "utf8") > maxBytes) return null;
  return text;
}

export async function POST(req: NextRequest) {
  const rl = await checkRateLimit(`sol-rpc:${getClientIp(req)}`, 90, 60);
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds);
  }

  // H-V4-07: Enforce strict Content-Type: application/json to block simple cross-site form/text POSTs.
  const rawContentType = (req.headers.get("content-type") ?? "").toLowerCase();
  const mimeType = rawContentType.split(";")[0]?.trim() ?? "";
  if (mimeType !== "application/json") {
    return NextResponse.json(
      { error: "Content-Type must be application/json." },
      { status: 415 }
    );
  }

  // H-V4-07: Require authenticated user OR verified first-party same-origin browser request.
  const authHeader = req.headers.get("authorization");
  const authedUser = authHeader ? await getAuthedDbUser(authHeader) : null;
  if (!authedUser && !isAllowedSameOrigin(req)) {
    return NextResponse.json(
      { error: "Forbidden: same-origin request or authentication required." },
      { status: 403 }
    );
  }

  let body: unknown;
  try {
    const rawText = await readRequestTextWithLimit(req, MAX_REQUEST_BYTES);
    body = JSON.parse(rawText);
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      return NextResponse.json(
        { error: "JSON-RPC request body too large." },
        { status: 413 }
      );
    }
    return NextResponse.json({ error: "Invalid JSON-RPC body." }, { status: 400 });
  }

  // Only allow single JSON-RPC object calls with an allowlisted method
  if (!isPlainObject(body)) {
    return NextResponse.json(
      { error: "Batch or non-object JSON-RPC requests are not allowed." },
      { status: 400 }
    );
  }

  const method = typeof body.method === "string" ? body.method : "";
  if (!ALLOWED_METHODS.has(method)) {
    return NextResponse.json(
      { error: `RPC method '${method}' is not allowed.` },
      { status: 403 }
    );
  }

  const paramCheck = validateMethodParams(
    method,
    body.params,
    authedUser !== null,
  );
  if (!paramCheck.ok) {
    return NextResponse.json(
      { error: paramCheck.error },
      { status: paramCheck.status }
    );
  }

  const rawId = body.id;
  const safeId: string | number | null =
    typeof rawId === "number" && Number.isFinite(rawId)
      ? rawId
      : typeof rawId === "string" && rawId.length <= 64
        ? rawId
        : rawId === null
          ? null
          : 1;

  try {
    const upstream = await fetch(getSolanaRpcUrl(), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: safeId,
        method,
        ...(body.params !== undefined ? { params: body.params } : {}),
      }),
      cache: "no-store",
      signal: AbortSignal.timeout(15_000),
    });

    if (!upstream.ok) {
      try {
        await upstream.body?.cancel();
      } catch {
        /* ignore */
      }
      return NextResponse.json(
        {
          jsonrpc: "2.0",
          id: safeId,
          error: {
            code: -32000,
            message: `Solana RPC upstream error (HTTP ${upstream.status})`,
          },
        },
        { status: 502 }
      );
    }

    const text = await readResponseTextWithLimit(
      upstream,
      MAX_UPSTREAM_RESPONSE_BYTES,
    );
    if (text === null) {
      return NextResponse.json(
        {
          jsonrpc: "2.0",
          id: safeId,
          error: {
            code: -32000,
            message: "Solana RPC response exceeded maximum allowed size.",
          },
        },
        { status: 502 }
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return NextResponse.json(
        {
          jsonrpc: "2.0",
          id: safeId,
          error: {
            code: -32000,
            message: "Solana RPC upstream returned non-JSON response.",
          },
        },
        { status: 502 }
      );
    }

    if (!isPlainObject(parsed)) {
      return NextResponse.json(
        {
          jsonrpc: "2.0",
          id: safeId,
          error: {
            code: -32000,
            message: "Solana RPC upstream returned malformed payload.",
          },
        },
        { status: 502 }
      );
    }

    // H-V4-05 / H-V4-07: Sanitize any JSON-RPC error messages before returning to callers.
    if (isPlainObject(parsed.error)) {
      const sanitizedError: Record<string, unknown> = {
        code: typeof parsed.error.code === "number" ? parsed.error.code : -32000,
        message: redactRpcError(parsed.error.message ?? "RPC error"),
      };
      if (parsed.error.data !== undefined && typeof parsed.error.data === "string") {
        sanitizedError.data = redactRpcError(parsed.error.data);
      } else if (isPlainObject(parsed.error.data)) {
        sanitizedError.data = parsed.error.data;
      }
      return NextResponse.json(
        { jsonrpc: "2.0", id: safeId, error: sanitizedError },
        { status: 200, headers: { "Cache-Control": "private, no-store" } }
      );
    }

    return NextResponse.json(parsed, {
      status: 200,
      headers: { "Cache-Control": "private, no-store" },
    });
  } catch (err) {
    console.warn("[api/solana/rpc] upstream failure:", redactRpcError(err));
    return NextResponse.json(
      { error: "Solana RPC upstream request failed." },
      { status: 502 }
    );
  }
}
