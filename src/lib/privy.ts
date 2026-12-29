import { createHash } from "node:crypto";
import { PrivyClient } from "@privy-io/node";
import { getRedis } from "@/lib/redis";

const EVM_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const SOLANA_ADDRESS_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const ACCOUNTS_SUMMARY_TTL_SEC = 2 * 60;
const ACCOUNTS_SUMMARY_TTL_MS = ACCOUNTS_SUMMARY_TTL_SEC * 1000;
const ACCOUNTS_SUMMARY_L1_HYDRATION_TTL_MS = Math.min(
  60_000,
  Math.floor(ACCOUNTS_SUMMARY_TTL_MS / 4),
);
const ACCOUNTS_SUMMARY_MAX_ENTRIES = 2_000;

export type PrivyUserAccountsSummary = {
  twitterConnected: boolean;
  twitterUsername: string | null;
  solanaWallets: string[];
  evmWallets: string[];
};

type CachedAccountsEntry = {
  summary: PrivyUserAccountsSummary;
  expiresAt: number;
};

const accountsSummaryCache = new Map<string, CachedAccountsEntry>();

function emptyAccountsSummary(): PrivyUserAccountsSummary {
  return {
    twitterConnected: false,
    twitterUsername: null,
    solanaWallets: [],
    evmWallets: [],
  };
}

function getPrivyCredentials(): {
  appId: string;
  appSecret: string;
  jwtVerificationKey?: string;
} | null {
  const appId = (
    process.env.NEXT_PUBLIC_PRIVY_APP_ID ||
    process.env.PRIVY_APP_ID ||
    ""
  ).trim();
  const appSecret = (process.env.PRIVY_APP_SECRET || "").trim();
  if (!appId || !appSecret) return null;
  const jwtVerificationKey =
    (process.env.PRIVY_JWT_VERIFICATION_KEY || "").trim() || undefined;
  return { appId, appSecret, jwtVerificationKey };
}

let cachedPrivyClient: { key: string; client: PrivyClient } | null = null;

function getPrivyClient(): PrivyClient | null {
  const creds = getPrivyCredentials();
  if (!creds) return null;
  const cacheKey = `${creds.appId}\0${creds.appSecret}\0${creds.jwtVerificationKey ?? ""}`;
  if (cachedPrivyClient && cachedPrivyClient.key === cacheKey) {
    return cachedPrivyClient.client;
  }
  const client = new PrivyClient({
    appId: creds.appId,
    appSecret: creds.appSecret,
    ...(creds.jwtVerificationKey
      ? { jwtVerificationKey: creds.jwtVerificationKey }
      : {}),
  });
  cachedPrivyClient = { key: cacheKey, client };
  return client;
}

export function isPrivyApiConfigured(): boolean {
  return getPrivyCredentials() !== null;
}

function setCachedAccountsSummary(
  did: string,
  summary: PrivyUserAccountsSummary,
  ttlMs = ACCOUNTS_SUMMARY_TTL_MS,
): void {
  const now = Date.now();
  if (accountsSummaryCache.size >= ACCOUNTS_SUMMARY_MAX_ENTRIES) {
    for (const [k, entry] of accountsSummaryCache) {
      if (entry.expiresAt <= now) {
        accountsSummaryCache.delete(k);
      }
    }
    while (accountsSummaryCache.size >= ACCOUNTS_SUMMARY_MAX_ENTRIES) {
      const oldestKey = accountsSummaryCache.keys().next().value;
      if (oldestKey === undefined) break;
      accountsSummaryCache.delete(oldestKey);
    }
  }
  accountsSummaryCache.delete(did);
  accountsSummaryCache.set(did, {
    summary,
    expiresAt: now + ttlMs,
  });
}

function accountsSummaryRedisKey(did: string): string {
  const digest = createHash("sha256").update(did, "utf8").digest("hex").slice(0, 32);
  return `privy:accounts:v1:${digest}`;
}

function isValidAccountsSummary(raw: unknown): raw is PrivyUserAccountsSummary {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const obj = raw as Record<string, unknown>;
  return (
    typeof obj.twitterConnected === "boolean" &&
    (obj.twitterUsername === null || typeof obj.twitterUsername === "string") &&
    Array.isArray(obj.solanaWallets) &&
    obj.solanaWallets.every((w) => typeof w === "string") &&
    Array.isArray(obj.evmWallets) &&
    obj.evmWallets.every((w) => typeof w === "string")
  );
}

function getCachedAccountsSummary(did: string): PrivyUserAccountsSummary | null {
  const cached = accountsSummaryCache.get(did);
  if (!cached) return null;
  if (cached.expiresAt <= Date.now()) {
    accountsSummaryCache.delete(did);
    return null;
  }
  return cached.summary;
}

async function getDistributedAccountsSummary(
  did: string,
): Promise<PrivyUserAccountsSummary | null> {
  const mem = getCachedAccountsSummary(did);
  if (mem) return mem;

  const redis = getRedis();
  if (!redis) return null;
  try {
    const raw = await redis.get(accountsSummaryRedisKey(did));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (!isValidAccountsSummary(parsed)) return null;
    setCachedAccountsSummary(did, parsed, ACCOUNTS_SUMMARY_L1_HYDRATION_TTL_MS);
    return parsed;
  } catch {
    return null;
  }
}

async function setDistributedAccountsSummary(
  did: string,
  summary: PrivyUserAccountsSummary,
): Promise<void> {
  setCachedAccountsSummary(did, summary);
  const redis = getRedis();
  if (!redis) return;
  try {
    await redis.set(
      accountsSummaryRedisKey(did),
      JSON.stringify(summary),
      "EX",
      ACCOUNTS_SUMMARY_TTL_SEC,
    );
  } catch {
    /* optional distributed cache */
  }
}

function parseLinkedAccounts(
  linked: unknown
): PrivyUserAccountsSummary {
  if (!Array.isArray(linked)) return emptyAccountsSummary();

  let twitterConnected = false;
  let twitterUsername: string | null = null;
  const solanaSet = new Set<string>();
  const evmByLower = new Map<string, string>();

  for (const raw of linked) {
    if (!raw || typeof raw !== "object") continue;
    const acc = raw as Record<string, unknown>;
    const accType = typeof acc.type === "string" ? acc.type.toLowerCase() : "";

    if (accType === "twitter_oauth") {
      twitterConnected = true;
      if (typeof acc.username === "string" && acc.username.trim()) {
        twitterUsername = acc.username.trim().replace(/^@+/, "");
      }
      continue;
    }

    if (accType !== "wallet" && accType !== "smart_wallet") {
      continue;
    }

    const addr = typeof acc.address === "string" ? acc.address.trim() : "";
    if (!addr) continue;

    const chainType =
      typeof acc.chain_type === "string" ? acc.chain_type.toLowerCase() : "";

    if (chainType === "ethereum" || (!chainType && EVM_ADDRESS_RE.test(addr))) {
      if (EVM_ADDRESS_RE.test(addr)) {
        const lower = addr.toLowerCase();
        if (!evmByLower.has(lower)) {
          evmByLower.set(lower, addr);
        }
      }
    } else if (
      chainType === "solana" ||
      (!chainType && SOLANA_ADDRESS_RE.test(addr))
    ) {
      if (SOLANA_ADDRESS_RE.test(addr)) {
        solanaSet.add(addr);
      }
    } else if (EVM_ADDRESS_RE.test(addr)) {
      const lower = addr.toLowerCase();
      if (!evmByLower.has(lower)) {
        evmByLower.set(lower, addr);
      }
    } else if (SOLANA_ADDRESS_RE.test(addr)) {
      solanaSet.add(addr);
    }
  }

  return {
    twitterConnected,
    twitterUsername,
    solanaWallets: Array.from(solanaSet),
    evmWallets: Array.from(evmByLower.values()),
  };
}

export async function verifyBearerAccessToken(
  authorization: string | null
): Promise<{ userId: string } | null> {
  if (!authorization) return null;
  const match = /^Bearer\s+(.+)$/i.exec(authorization.trim());
  const token = match?.[1]?.trim() || null;
  if (!token || token.startsWith("ext_v1.")) return null;
  const privy = getPrivyClient();
  if (!privy) return null;
  try {
    const verified = await privy.utils().auth().verifyAuthToken(token);
    return { userId: verified.user_id };
  } catch {
    return null;
  }
}

export async function fetchPrivyUserAccountsStrict(
  privyDid: string,
  bypassCache = false
): Promise<{
  configured: boolean;
  ok: boolean;
  summary: PrivyUserAccountsSummary;
  error?: string;
}> {
  const did = privyDid.trim();
  const privy = getPrivyClient();
  if (!privy) {
    return {
      configured: false,
      ok: false,
      summary: emptyAccountsSummary(),
      error: "privy_not_configured",
    };
  }
  if (!did) {
    return {
      configured: true,
      ok: false,
      summary: emptyAccountsSummary(),
      error: "missing_privy_did",
    };
  }
  if (!bypassCache) {
    const cached = await getDistributedAccountsSummary(did);
    if (cached) {
      return { configured: true, ok: true, summary: cached };
    }
  }

  try {
    const user = await privy.users()._get(did);
    const summary = parseLinkedAccounts(user?.linked_accounts);
    await setDistributedAccountsSummary(did, summary);
    return { configured: true, ok: true, summary };
  } catch {
    return {
      configured: true,
      ok: false,
      summary: emptyAccountsSummary(),
      error: "privy_api_error",
    };
  }
}

export async function getPrivyUserAccountsSummary(
  privyDid: string,
  bypassCache = false
): Promise<PrivyUserAccountsSummary> {
  const res = await fetchPrivyUserAccountsStrict(privyDid, bypassCache);
  return res.summary;
}

export async function getPrivyUserEthWallets(
  privyDid: string,
  bypassCache = false
): Promise<string[]> {
  const res = await fetchPrivyUserAccountsStrict(privyDid, bypassCache);
  return res.summary.evmWallets;
}

export async function getPrivyUserSolanaWallets(
  privyDid: string,
  bypassCache = false
): Promise<string[]> {
  // H-11: Route through cached `fetchPrivyUserAccountsStrict` instead of uncached `_get` calls.
  const res = await fetchPrivyUserAccountsStrict(privyDid, bypassCache);
  return res.summary.solanaWallets;
}

export async function verifyPrivyUserOwnsSolanaWallet(
  privyDid: string,
  walletAddress: string,
  bypassCache = true
): Promise<boolean> {
  const target = walletAddress.trim();
  if (!target) return false;
  const wallets = await getPrivyUserSolanaWallets(privyDid, bypassCache);
  if (wallets.includes(target)) return true;
  if (!bypassCache) {
    const freshWallets = await getPrivyUserSolanaWallets(privyDid, true);
    return freshWallets.includes(target);
  }
  return false;
}

function privyUserMatchesEmail(user: unknown, cleanEmail: string): boolean {
  if (!user || typeof user !== "object") return false;
  const linked = (user as { linked_accounts?: unknown }).linked_accounts;
  if (!Array.isArray(linked)) return false;
  for (const raw of linked) {
    if (!raw || typeof raw !== "object") continue;
    const acc = raw as Record<string, unknown>;
    const accType = typeof acc.type === "string" ? acc.type.toLowerCase() : "";
    if (accType === "email" && typeof acc.address === "string") {
      if (acc.address.trim().toLowerCase() === cleanEmail) return true;
    }
    if (
      (accType === "google_oauth" ||
        accType === "apple_oauth" ||
        accType === "discord_oauth" ||
        accType === "github_oauth" ||
        accType === "linkedin_oauth" ||
        accType === "spotify_oauth") &&
      typeof acc.email === "string"
    ) {
      if (acc.email.trim().toLowerCase() === cleanEmail) return true;
    }
  }
  return false;
}

export type PrivyEmailLookupResult =
  | { status: "ok"; dids: string[] }
  | { status: "not_found"; dids: [] }
  | { status: "transient_error"; dids: [] };

export type PrivyWalletLookupResult =
  | { status: "ok"; did: string }
  | { status: "not_found"; did: null }
  | { status: "transient_error"; did: null };

function isPrivyNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const obj = err as { status?: unknown; statusCode?: unknown; code?: unknown; message?: unknown };
  if (obj.status === 404 || obj.statusCode === 404) return true;
  if (obj.code === "not_found" || obj.code === "user_not_found") return true;
  if (typeof obj.message === "string" && /\b404\b|\bnot\s*found\b/i.test(obj.message)) {
    return true;
  }
  return false;
}

/**
 * Tri-state Privy email directory lookup (H-4): distinguishes definitive `not_found`
 * from `transient_error` (429/5xx/network/unconfigured) so callers never poison negative caches.
 */
export async function findPrivyDidsByEmailDetailed(
  email: string,
): Promise<PrivyEmailLookupResult> {
  const clean = email.trim().toLowerCase();
  if (!clean) return { status: "not_found", dids: [] };
  const privy = getPrivyClient();
  if (!privy) return { status: "transient_error", dids: [] };

  const dids = new Set<string>();
  const [directRes, searchRes] = await Promise.allSettled([
    privy.users().getByEmailAddress({ address: clean }),
    privy.users().search({ searchTerm: clean }),
  ]);

  let sawTransientError = false;

  if (directRes.status === "fulfilled") {
    const id = directRes.value?.id;
    if (typeof id === "string" && id.trim()) {
      dids.add(id.trim());
    }
  } else if (!isPrivyNotFoundError(directRes.reason)) {
    sawTransientError = true;
  }

  if (searchRes.status === "fulfilled" && searchRes.value) {
    const raw = searchRes.value as unknown;
    const candidates: unknown[] = Array.isArray(raw)
      ? raw
      : Array.isArray((raw as { data?: unknown }).data)
        ? ((raw as { data: unknown[] }).data)
        : [raw];
    for (const candidate of candidates) {
      if (!candidate || typeof candidate !== "object") continue;
      const id = (candidate as { id?: unknown }).id;
      if (typeof id !== "string" || !id.trim()) continue;
      if (privyUserMatchesEmail(candidate, clean)) {
        dids.add(id.trim());
      }
    }
  } else if (searchRes.status === "rejected" && !isPrivyNotFoundError(searchRes.reason)) {
    sawTransientError = true;
  }

  if (dids.size > 0) {
    return { status: "ok", dids: Array.from(dids) };
  }
  if (sawTransientError) {
    return { status: "transient_error", dids: [] };
  }
  return { status: "not_found", dids: [] };
}

/**
 * Resolve all Comment Protocol Privy DIDs matching an email address,
 * including both standalone email accounts and OAuth-linked emails (e.g. Google OAuth).
 */
export async function findPrivyDidsByEmail(email: string): Promise<string[]> {
  const res = await findPrivyDidsByEmailDetailed(email);
  return res.dids;
}

/** Resolve a Comment Protocol Privy DID from an email address (server-to-server L2 handle sync). */
export async function findPrivyDidByEmail(email: string): Promise<string | null> {
  const dids = await findPrivyDidsByEmail(email);
  return dids[0] ?? null;
}

/**
 * Tri-state Privy wallet directory lookup (H-4): distinguishes definitive `not_found`
 * from `transient_error` so callers never poison negative caches on Privy outages.
 */
export async function findPrivyDidByWalletDetailed(
  wallet: string,
): Promise<PrivyWalletLookupResult> {
  const clean = wallet.trim();
  if (!clean) return { status: "not_found", did: null };
  const privy = getPrivyClient();
  if (!privy) return { status: "transient_error", did: null };
  try {
    const user = await privy.users().getByWalletAddress({ address: clean });
    const id = typeof user?.id === "string" && user.id.trim() ? user.id.trim() : null;
    return id ? { status: "ok", did: id } : { status: "not_found", did: null };
  } catch (err) {
    if (isPrivyNotFoundError(err)) {
      return { status: "not_found", did: null };
    }
    return { status: "transient_error", did: null };
  }
}

/** Resolve a Comment Protocol Privy DID from a Solana or EVM wallet address. */
export async function findPrivyDidByWallet(wallet: string): Promise<string | null> {
  const res = await findPrivyDidByWalletDetailed(wallet);
  return res.did;
}
