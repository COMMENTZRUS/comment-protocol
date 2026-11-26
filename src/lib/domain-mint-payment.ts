import { PublicKey } from "@solana/web3.js";
import { getSolanaRpcUrl } from "@/lib/solana-json-rpc";

export const DOMAIN_MINT_SOL = 0.42069;
export const DOMAIN_MINT_LAMPORTS = 420_690_000;
export const DOMAIN_MINT_RECIPIENT = "6ZcvTkx4n2VKr24ce2AnKpo55iXKNudRdyLYwkZEVDEh";

/** 50% -> New Domain Prize Pool | 30% -> Hall of Fame & OG Collection Splitter | 20% -> Treasury */
export const DOMAIN_MINT_POOL_SEED_BPS = 5000;
export const DOMAIN_MINT_OG_SPLITTER_BPS = 3000;
export const DOMAIN_MINT_TREASURY_BPS = 2000;

export const DOMAIN_MINT_POOL_SEED_LAMPORTS = 210_345_000; // 0.210345 SOL (50%)
export const DOMAIN_MINT_OG_SPLITTER_LAMPORTS = 126_207_000; // 0.126207 SOL (30%)
export const DOMAIN_MINT_TREASURY_LAMPORTS = 84_138_000; // 0.084138 SOL (20%)

const MAX_PAYMENT_AGE_SEC = 60 * 20;

function validSolPubkey(raw: string | undefined): string | null {
  const s = raw?.trim();
  if (!s) return null;
  try {
    const pk = new PublicKey(s);
    return pk.toBase58() === s ? s : null;
  } catch {
    return null;
  }
}

export type DomainMintSplitLeg = {
  role: "domain_pool" | "og_hof_splitter" | "treasury";
  bps: number;
  lamports: number;
  recipient: string;
};

/**
 * Returns the 3 atomic SOL transfer legs for a .42069 SOL domain mint:
 * 50% domain prize pool seed, 30% global Hall of Fame / OG Collection splitter, 20% treasury.
 */
export function getDomainMintSplitLegs(): DomainMintSplitLeg[] {
  const domainPoolRecipient =
    validSolPubkey(process.env.NEXT_PUBLIC_SOLANA_PRIZE_TREASURY_ADDRESS) ??
    DOMAIN_MINT_RECIPIENT;
  const ogSplitterRecipient =
    validSolPubkey(process.env.NEXT_PUBLIC_SOLANA_OG_SPLITTER_ADDRESS) ??
    DOMAIN_MINT_RECIPIENT;
  const treasuryRecipient =
    validSolPubkey(process.env.NEXT_PUBLIC_SOLANA_TREASURY_ADDRESS) ??
    DOMAIN_MINT_RECIPIENT;

  return [
    {
      role: "domain_pool",
      bps: DOMAIN_MINT_POOL_SEED_BPS,
      lamports: DOMAIN_MINT_POOL_SEED_LAMPORTS,
      recipient: domainPoolRecipient,
    },
    {
      role: "og_hof_splitter",
      bps: DOMAIN_MINT_OG_SPLITTER_BPS,
      lamports: DOMAIN_MINT_OG_SPLITTER_LAMPORTS,
      recipient: ogSplitterRecipient,
    },
    {
      role: "treasury",
      bps: DOMAIN_MINT_TREASURY_BPS,
      lamports: DOMAIN_MINT_TREASURY_LAMPORTS,
      recipient: treasuryRecipient,
    },
  ];
}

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

/**
 * Verifies the finalized .42069 SOL domain mint transaction across all split recipients
 * (50% domain prize pool, 30% Hall of Fame / OG Collection splitter, 20% treasury).
 */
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
  const legs = getDomainMintSplitLegs();

  // Required lamports aggregated per unique recipient address
  const requiredByRecipient = new Map<string, bigint>();
  for (const leg of legs) {
    requiredByRecipient.set(
      leg.recipient,
      (requiredByRecipient.get(leg.recipient) ?? BigInt(0)) + BigInt(leg.lamports)
    );
  }

  // Actual transferred lamports aggregated per recipient in this tx
  const receivedByRecipient = new Map<string, bigint>();
  const instructions = result.transaction?.message?.instructions ?? [];
  for (const ix of instructions) {
    if (ix.program !== "system") continue;
    const parsed = ix.parsed;
    if (!parsed || parsed.type !== "transfer") continue;
    const destination = parsed.info?.destination;
    if (!destination || !requiredByRecipient.has(destination)) continue;
    if (expectedPayer && parsed.info?.source !== expectedPayer) continue;
    const lamports = parseLamportsBigInt(parsed.info?.lamports);
    if (lamports === null || lamports <= BigInt(0)) continue;
    receivedByRecipient.set(
      destination,
      (receivedByRecipient.get(destination) ?? BigInt(0)) + lamports
    );
  }

  for (const [recipient, minRequired] of requiredByRecipient.entries()) {
    const got = receivedByRecipient.get(recipient) ?? BigInt(0);
    if (got < minRequired) return false;
  }

  return true;
}

let cachedSolPrice: { usd: number; fetchedAt: number } | null = null;
const SOL_PRICE_TTL_MS = 5 * 60 * 1000;
const FALLBACK_SOL_USD = 150;

/** Fetches live SOL/USD spot price (cached 5m) to value SOL mint seeds in USDC micro-units. */
export async function fetchSolUsdPrice(): Promise<number> {
  if (cachedSolPrice && Date.now() - cachedSolPrice.fetchedAt < SOL_PRICE_TTL_MS) {
    return cachedSolPrice.usd;
  }

  try {
    const res = await fetch(
      "https://api.coingecko.com/api/v3/simple/price?ids=solana&vs_currencies=usd",
      { cache: "no-store", signal: AbortSignal.timeout(4_000) }
    );
    if (res.ok) {
      const j = (await res.json()) as { solana?: { usd?: number } };
      const p = j?.solana?.usd;
      if (typeof p === "number" && Number.isFinite(p) && p > 1 && p < 100_000) {
        cachedSolPrice = { usd: p, fetchedAt: Date.now() };
        return p;
      }
    }
  } catch {
    // Fall through to fallback
  }

  return cachedSolPrice?.usd ?? FALLBACK_SOL_USD;
}

/** Converts lamports to exact micro-USDC (6 decimals) using integer cent precision. */
export function lamportsToMicroUsdc(lamports: number, solUsdPrice: number): bigint {
  const priceCents = BigInt(Math.max(1, Math.round(solUsdPrice * 100)));
  // lamports * (priceCents / 100) / 1e9 * 1e6 = lamports * priceCents / 100_000
  return (BigInt(lamports) * priceCents) / BigInt(100_000);
}
