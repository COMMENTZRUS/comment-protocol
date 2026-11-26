import { PublicKey } from "@solana/web3.js";
import { getSolanaRpcUrl } from "@/lib/solana-json-rpc";
import {
  fetchSolUsdPrice as fetchMultiSourceSolUsdPrice,
  SolPriceUnavailableError,
} from "@/lib/prize-pools/sol-price";

export { SolPriceUnavailableError };

export const DOMAIN_MINT_SOL = 4.2;
export const DOMAIN_MINT_LAMPORTS = 4_200_000_000;
export const DOMAIN_MINT_RECIPIENT = "6ZcvTkx4n2VKr24ce2AnKpo55iXKNudRdyLYwkZEVDEh";

/** 50% -> New Domain Prize Pool Seed | 50% -> Protocol Treasury */
export const DOMAIN_MINT_POOL_SEED_BPS = 5000;
export const DOMAIN_MINT_TREASURY_BPS = 5000;

export const DOMAIN_MINT_POOL_SEED_LAMPORTS = 2_100_000_000; // 2.10 SOL (50%)
export const DOMAIN_MINT_TREASURY_LAMPORTS = 2_100_000_000; // 2.10 SOL (50%)

const MAX_PAYMENT_AGE_SEC = 60 * 30; // 30 minutes max tx age
const MAX_FUTURE_SKEW_SEC = 300;
const SOLANA_SIG_RE = /^[1-9A-HJ-NP-Za-km-z]{64,100}$/;
const MEMO_PROGRAM_IDS = new Set([
  "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr",
  "Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo",
]);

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
 * Returns the 2 atomic SOL transfer legs for a 4.20 SOL domain mint:
 * 50% (2.10 SOL) new domain prize pool seed, 50% (2.10 SOL) protocol treasury.
 */
export function getDomainMintSplitLegs(): DomainMintSplitLeg[] {
  const domainPoolRecipient =
    validSolPubkey(process.env.SOLANA_PRIZE_TREASURY_ADDRESS) ??
    validSolPubkey(process.env.NEXT_PUBLIC_SOLANA_PRIZE_TREASURY_ADDRESS) ??
    DOMAIN_MINT_RECIPIENT;
  const treasuryRecipient =
    validSolPubkey(process.env.SOLANA_TREASURY_ADDRESS) ??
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

type SolanaAccountKeyEntry = string | { pubkey?: string; signer?: boolean; writable?: boolean };

type SolanaTxParsed = {
  blockTime?: number | null;
  meta?: {
    err?: unknown;
    preBalances?: number[];
    postBalances?: number[];
    loadedAddresses?: {
      writable?: string[];
      readonly?: string[];
    };
  } | null;
  transaction?: {
    message?: {
      accountKeys?: SolanaAccountKeyEntry[];
      instructions?: Array<{
        program?: string;
        programId?: string;
        parsed?:
          | string
          | {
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
 * Verifies the finalized 4.20 SOL domain mint transaction across the 50/50 split recipients
 * (50% domain prize pool seed, 50% protocol treasury):
 * - ALWAYS requires a valid verified expectedPayerWallet (never skips payer verification)
 * - Enforces commitment: "finalized", meta.err === null, and blockTime recency (<= 30 min)
 * - Verifies expectedPayerWallet signed the transaction
 * - Cross-checks BOTH parsed system transfer instructions AND net lamport deltas
 *   (postBalances[idx] - preBalances[idx]) for every recipient vault (and payer debit)
 * - If a domain-mint Memo instruction is present and expectedHostname is given, enforces exact match
 */
export async function verifyDomainMintPayment(
  signature: string,
  expectedPayerWallet: string | null | undefined,
  options?: { expectedHostname?: string }
): Promise<boolean> {
  const sig = signature?.trim() ?? "";
  if (!SOLANA_SIG_RE.test(sig)) return false;

  // NEVER skip payer verification: caller must provide a valid verified payer wallet
  const expectedPayer = validSolPubkey(expectedPayerWallet ?? undefined);
  if (!expectedPayer) return false;

  const result = await solanaRpc<SolanaTxParsed | null>("getTransaction", [
    sig,
    {
      encoding: "jsonParsed",
      commitment: "finalized",
      maxSupportedTransactionVersion: 0,
    },
  ]);
  if (!result || result.meta?.err != null) return false;

  const blockTime = result.blockTime ?? 0;
  if (typeof blockTime !== "number" || !Number.isFinite(blockTime) || blockTime <= 0) {
    return false;
  }
  const nowSec = Math.floor(Date.now() / 1000);
  const ageSec = nowSec - blockTime;
  if (ageSec > MAX_PAYMENT_AGE_SEC || ageSec < -MAX_FUTURE_SKEW_SEC) {
    return false;
  }

  // Resolve full account keys (static + ALT loaded addresses) and verify payer was a signer
  const staticEntries = result.transaction?.message?.accountKeys ?? [];
  const staticKeys: string[] = [];
  let payerIsSigner = false;
  for (const entry of staticEntries) {
    if (typeof entry === "string") {
      staticKeys.push(entry);
    } else {
      const pk = entry?.pubkey ?? "";
      staticKeys.push(pk);
      if (pk === expectedPayer && entry?.signer === true) {
        payerIsSigner = true;
      }
    }
  }
  if (!payerIsSigner) return false;

  const allAccountKeys = [
    ...staticKeys,
    ...(result.meta?.loadedAddresses?.writable ?? []),
    ...(result.meta?.loadedAddresses?.readonly ?? []),
  ];

  const preBalances = result.meta?.preBalances;
  const postBalances = result.meta?.postBalances;
  if (
    !Array.isArray(preBalances) ||
    !Array.isArray(postBalances) ||
    preBalances.length !== postBalances.length
  ) {
    return false;
  }

  // If a domain-mint memo is present and expectedHostname was supplied, enforce binding
  const instructions = result.transaction?.message?.instructions ?? [];
  if (options?.expectedHostname) {
    const expectedMemo = `comment-protocol:domain-mint:${options.expectedHostname.toLowerCase()}`;
    const mintMemos: string[] = [];
    for (const ix of instructions) {
      const isMemo =
        ix.program === "spl-memo" ||
        (typeof ix.programId === "string" && MEMO_PROGRAM_IDS.has(ix.programId));
      if (isMemo && typeof ix.parsed === "string") {
        const m = ix.parsed.trim();
        if (m.startsWith("comment-protocol:domain-mint:")) {
          mintMemos.push(m.toLowerCase());
        }
      }
    }
    if (mintMemos.length > 0 && !mintMemos.includes(expectedMemo)) {
      return false;
    }
  }

  const legs = getDomainMintSplitLegs();
  const requiredByRecipient = new Map<string, bigint>();
  let totalRequiredLamports = BigInt(0);
  for (const leg of legs) {
    const amt = BigInt(leg.lamports);
    totalRequiredLamports += amt;
    requiredByRecipient.set(
      leg.recipient,
      (requiredByRecipient.get(leg.recipient) ?? BigInt(0)) + amt
    );
  }

  const receivedByRecipient = new Map<string, bigint>();
  for (const ix of instructions) {
    if (ix.program !== "system") continue;
    const parsed = ix.parsed;
    if (!parsed || typeof parsed !== "object" || parsed.type !== "transfer") continue;
    const destination = parsed.info?.destination;
    if (!destination || !requiredByRecipient.has(destination)) continue;
    if (parsed.info?.source !== expectedPayer) continue;
    const lamports = parseLamportsBigInt(parsed.info?.lamports);
    if (lamports === null || lamports <= BigInt(0)) continue;
    receivedByRecipient.set(
      destination,
      (receivedByRecipient.get(destination) ?? BigInt(0)) + lamports
    );
  }

  // Verify BOTH instruction sums AND net lamport balance deltas (postBalances - preBalances)
  for (const [recipient, minRequired] of requiredByRecipient.entries()) {
    const gotFromIx = receivedByRecipient.get(recipient) ?? BigInt(0);
    if (gotFromIx < minRequired) return false;

    const recipientIdx = allAccountKeys.indexOf(recipient);
    if (recipientIdx < 0 || recipientIdx >= preBalances.length) return false;
    const pre = parseLamportsBigInt(preBalances[recipientIdx]);
    const post = parseLamportsBigInt(postBalances[recipientIdx]);
    if (pre === null || post === null) return false;

    // If the payer is not the recipient itself, require strict net lamport increase >= minRequired
    if (recipient !== expectedPayer) {
      const netDelta = post - pre;
      if (netDelta < minRequired) return false;
    }
  }

  // Cross-check net lamport debit on expectedPayer (unless payer is also one of the recipients)
  if (!requiredByRecipient.has(expectedPayer)) {
    const payerIdx = allAccountKeys.indexOf(expectedPayer);
    if (payerIdx < 0 || payerIdx >= preBalances.length) return false;
    const payerPre = parseLamportsBigInt(preBalances[payerIdx]);
    const payerPost = parseLamportsBigInt(postBalances[payerIdx]);
    if (payerPre === null || payerPost === null) return false;
    const netOutflow = payerPre - payerPost;
    if (netOutflow < totalRequiredLamports) return false;
  }

  return true;
}

/**
 * Fetches live SOL/USD spot price via multi-source median (CoinGecko, Coinbase, Kraken).
 * Fails closed (throws SolPriceUnavailableError) when no fresh price is available.
 */
export async function fetchSolUsdPrice(): Promise<number> {
  return fetchMultiSourceSolUsdPrice();
}

/** Converts lamports to exact micro-USDC (6 decimals) using integer cent precision. */
export function lamportsToMicroUsdc(lamports: number, solUsdPrice: number): bigint {
  const priceCents = BigInt(Math.max(1, Math.round(solUsdPrice * 100)));
  // lamports * (priceCents / 100) / 1e9 * 1e6 = lamports * priceCents / 100_000
  return (BigInt(lamports) * priceCents) / BigInt(100_000);
}
