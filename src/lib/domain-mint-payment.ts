import { PublicKey } from "@solana/web3.js";
import { getSolanaRpcUrl } from "@/lib/solana-json-rpc";

export const DOMAIN_MINT_SOL = 2;
export const DOMAIN_MINT_LAMPORTS = 2_000_000_000;
export const DOMAIN_MINT_RECIPIENT = "6ZcvTkx4n2VKr24ce2AnKpo55iXKNudRdyLYwkZEVDEh";

/** 97.3% -> New Domain Prize Pool Seed | 2.7% -> Protocol Treasury */
export const DOMAIN_MINT_POOL_SEED_BPS = 9730;
export const DOMAIN_MINT_TREASURY_BPS = 270;

export const DOMAIN_MINT_POOL_SEED_LAMPORTS = 1_946_000_000; // 1.946 SOL (97.3%)
export const DOMAIN_MINT_TREASURY_LAMPORTS = 54_000_000; // 0.054 SOL (2.7%)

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
  role: "domain_pool" | "treasury";
  bps: number;
  lamports: number;
  recipient: string;
};

/**
 * Returns the 2 atomic SOL transfer legs for a 2.00 SOL domain mint:
 * 97.3% (1.946 SOL) new domain prize pool seed, 2.7% (0.054 SOL) protocol fee.
 */
export function getDomainMintSplitLegs(): DomainMintSplitLeg[] {
  const domainPoolRecipient =
    validSolPubkey(process.env.NEXT_PUBLIC_SOLANA_PRIZE_TREASURY_ADDRESS) ??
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

export type VerifyDomainMintResult =
  | { ok: true; payerAddress: string | null }
  | { ok: false; code: "not_finalized" | "failed_tx" | "expired" | "mismatch"; error: string };

/**
 * Verifies the finalized 2.00 SOL domain mint transaction across the 97.3% / 2.7% split recipients
 * (97.3% domain prize pool seed, 2.7% protocol fee).
 */
export async function verifyDomainMintPaymentDetailed(
  signature: string,
  allowedPayerWallets?: string[] | string | null,
): Promise<VerifyDomainMintResult> {
  if (!signature || signature.length > 128) {
    return { ok: false, code: "mismatch", error: "Invalid transaction signature." };
  }
  const result = await solanaRpc<SolanaTxParsed | null>("getTransaction", [
    signature,
    {
      encoding: "jsonParsed",
      commitment: "finalized",
      maxSupportedTransactionVersion: 0,
    },
  ]);
  if (!result) {
    return {
      ok: false,
      code: "not_finalized",
      error: "Transaction is not finalized on Solana yet — wait a few seconds and click Retry.",
    };
  }
  if (result.meta?.err != null) {
    return { ok: false, code: "failed_tx", error: "Transaction failed on-chain." };
  }

  const blockTime = result.blockTime ?? 0;
  if (blockTime <= 0) {
    return { ok: false, code: "not_finalized", error: "Transaction timestamp unavailable yet." };
  }
  if (Date.now() / 1000 - blockTime > MAX_PAYMENT_AGE_SEC) {
    return { ok: false, code: "expired", error: "Payment transaction is older than 20 minutes." };
  }

  const allowedSet = new Set<string>();
  if (typeof allowedPayerWallets === "string" && allowedPayerWallets.trim()) {
    allowedSet.add(allowedPayerWallets.trim());
  } else if (Array.isArray(allowedPayerWallets)) {
    for (const w of allowedPayerWallets) {
      if (typeof w === "string" && w.trim()) allowedSet.add(w.trim());
    }
  }

  const legs = getDomainMintSplitLegs();
  const requiredByRecipient = new Map<string, bigint>();
  for (const leg of legs) {
    requiredByRecipient.set(
      leg.recipient,
      (requiredByRecipient.get(leg.recipient) ?? BigInt(0)) + BigInt(leg.lamports)
    );
  }

  const receivedByRecipient = new Map<string, bigint>();
  let detectedPayer: string | null = null;
  const instructions = result.transaction?.message?.instructions ?? [];
  for (const ix of instructions) {
    if (ix.program !== "system") continue;
    const parsed = ix.parsed;
    if (!parsed || parsed.type !== "transfer") continue;
    const destination = parsed.info?.destination;
    if (!destination || !requiredByRecipient.has(destination)) continue;
    const source = parsed.info?.source?.trim() || null;
    if (allowedSet.size > 0 && (!source || !allowedSet.has(source))) continue;
    const lamports = parseLamportsBigInt(parsed.info?.lamports);
    if (lamports === null || lamports <= BigInt(0)) continue;
    if (!detectedPayer && source) detectedPayer = source;
    receivedByRecipient.set(
      destination,
      (receivedByRecipient.get(destination) ?? BigInt(0)) + lamports
    );
  }

  for (const [recipient, minRequired] of requiredByRecipient.entries()) {
    const got = receivedByRecipient.get(recipient) ?? BigInt(0);
    if (got < minRequired) {
      return {
        ok: false,
        code: "mismatch",
        error: "Could not verify 2.00 SOL transfer to the Comment Protocol mint recipient.",
      };
    }
  }

  return { ok: true, payerAddress: detectedPayer };
}

export async function verifyDomainMintPayment(
  signature: string,
  expectedPayerWallet?: string | null,
): Promise<boolean> {
  const res = await verifyDomainMintPaymentDetailed(signature, expectedPayerWallet);
  return res.ok;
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
