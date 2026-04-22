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
          info?: { destination?: string; lamports?: number | string };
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

export async function verifyDomainMintPayment(signature: string): Promise<boolean> {
  const result = await solanaRpc<SolanaTxParsed | null>("getTransaction", [
    signature,
    {
      encoding: "jsonParsed",
      maxSupportedTransactionVersion: 0,
    },
  ]);
  if (!result || result.meta?.err != null) return false;

  const blockTime = result.blockTime ?? 0;
  if (blockTime <= 0) return false;
  if (Date.now() / 1000 - blockTime > MAX_PAYMENT_AGE_SEC) return false;

  const instructions = result.transaction?.message?.instructions ?? [];
  return instructions.some((ix) => {
    if (ix.program !== "system") return false;
    const parsed = ix.parsed;
    if (!parsed || parsed.type !== "transfer") return false;
    const destination = parsed.info?.destination;
    const lamportsRaw = parsed.info?.lamports;
    const lamports =
      typeof lamportsRaw === "string"
        ? Number.parseInt(lamportsRaw, 10)
        : typeof lamportsRaw === "number"
          ? lamportsRaw
          : 0;
    return destination === DOMAIN_MINT_RECIPIENT && lamports >= DOMAIN_MINT_LAMPORTS;
  });
}
