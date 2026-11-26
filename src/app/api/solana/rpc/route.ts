import { NextRequest, NextResponse } from "next/server";
import { getSolanaRpcUrl } from "@/lib/solana-json-rpc";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";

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

export async function POST(req: NextRequest) {
  const rl = await checkRateLimit(`sol-rpc:${getClientIp(req)}`, 90, 60);
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds);
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON-RPC body." }, { status: 400 });
  }

  // Only allow single JSON-RPC object calls with an allowlisted method
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return NextResponse.json(
      { error: "Batch or non-object JSON-RPC requests are not allowed." },
      { status: 400 }
    );
  }

  const rpcReq = body as {
    jsonrpc?: unknown;
    id?: unknown;
    method?: unknown;
    params?: unknown;
  };
  const method = typeof rpcReq.method === "string" ? rpcReq.method : "";
  if (!ALLOWED_METHODS.has(method)) {
    return NextResponse.json(
      { error: `RPC method '${method}' is not allowed.` },
      { status: 403 }
    );
  }

  try {
    const upstream = await fetch(getSolanaRpcUrl(), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: rpcReq.id ?? 1,
        method,
        ...(rpcReq.params !== undefined ? { params: rpcReq.params } : {}),
      }),
      cache: "no-store",
      signal: AbortSignal.timeout(15_000),
    });

    const text = await upstream.text();
    return new NextResponse(text, {
      status: upstream.status,
      headers: { "Content-Type": "application/json" },
    });
  } catch {
    return NextResponse.json(
      { error: "Solana RPC upstream request failed." },
      { status: 502 }
    );
  }
}
