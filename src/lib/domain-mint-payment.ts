import { getSolanaRpcUrl } from "@/lib/solana-json-rpc";

export const DOMAIN_MINT_SOL = 0.42069;
export const DOMAIN_MINT_LAMPORTS = 420_690_000;
export const DOMAIN_MINT_RECIPIENT = "6ZcvTkx4n2VKr24ce2AnKpo55iXKNudRdyLYwkZEVDEh";
const MAX_PAYMENT_AGE_SEC = 60 * 20;

type SolanaTxParsed = {
  blockTime?: number | null;
  meta?: { err?: unknown } | null;
  transaction?: {
    message?: {
      instructions?: Array<{
        program?: string;
        parsed?: {
          type?: string;
          info?: { source?: string; destination?: string; lamports?: number | string };
        };
      }>;
    };
  };
};

type JsonRpcResponse<T> = { result?: T; error?: { message: string; code?: number } };

async function solanaRpc<T>(method: string, params: unknown[]): Promise<T> {
  const res = await fetch(getSolanaRpcUrl(), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    cache: "no-store",
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    throw new Error(`Solana RPC HTTP ${res.status}`);
  }
  const j = (await res.json()) as JsonRpcResponse<T>;
  if (j.error) {
    throw new Error(j.error.message ?? "Solana RPC error");
  }
  return j.result as T;
}

function parseLamportsBigInt(raw: number | string | undefined): bigint | null {
  if (typeof raw === "string") {
    if (!/^\d+$/.test(raw)) return null;
    try {
      return BigInt(raw);
    } catch {
      return null;
    }
  }
  if (typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0) {
    return BigInt(raw);
  }
  return null;
}

const MIN_LAMPORTS = BigInt(DOMAIN_MINT_LAMPORTS);

export async function verifyDomainMintPayment(
  signature: string,
  expectedPayerWallet?: string | null,
): Promise<boolean> {
  if (!signature || signature.length > 128) return false;
  const result = await solanaRpc<SolanaTxParsed | null>("getTransaction", [
    signature,
    {
      encoding: "jsonParsed",
      commitment: "finalized",
      maxSupportedTransactionVersion: 0,
    },
  ]);
  if (!result || result.meta?.err != null) return false;

  const blockTime = result.blockTime ?? 0;
  if (blockTime <= 0) return false;
  if (Date.now() / 1000 - blockTime > MAX_PAYMENT_AGE_SEC) return false;

  const expectedPayer = expectedPayerWallet?.trim() || null;
  const instructions = result.transaction?.message?.instructions ?? [];
  return instructions.some((ix) => {
    if (ix.program !== "system") return false;
    const parsed = ix.parsed;
    if (!parsed || parsed.type !== "transfer") return false;
    const destination = parsed.info?.destination;
    if (expectedPayer && parsed.info?.source !== expectedPayer) {
      return false;
    }
    const lamports = parseLamportsBigInt(parsed.info?.lamports);
    return destination === DOMAIN_MINT_RECIPIENT && lamports !== null && lamports >= MIN_LAMPORTS;
  });
}
