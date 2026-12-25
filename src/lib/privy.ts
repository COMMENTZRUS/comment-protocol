import { PrivyClient } from "@privy-io/node";

const EVM_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const SOLANA_ADDRESS_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const ACCOUNTS_SUMMARY_TTL_MS = 2 * 60_000;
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

function getPrivyClient(): PrivyClient | null {
  const creds = getPrivyCredentials();
  if (!creds) return null;
  return new PrivyClient({
    appId: creds.appId,
    appSecret: creds.appSecret,
    ...(creds.jwtVerificationKey
      ? { jwtVerificationKey: creds.jwtVerificationKey }
      : {}),
  });
}

export function isPrivyApiConfigured(): boolean {
  return getPrivyCredentials() !== null;
}

function setCachedAccountsSummary(
  did: string,
  summary: PrivyUserAccountsSummary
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
    expiresAt: now + ACCOUNTS_SUMMARY_TTL_MS,
  });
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
  const token =
    authorization?.startsWith("Bearer ") ? authorization.slice(7).trim() : null;
  if (!token) return null;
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
    const cached = getCachedAccountsSummary(did);
    if (cached) {
      return { configured: true, ok: true, summary: cached };
    }
  }

  try {
    const user = await privy.users()._get(did);
    const summary = parseLinkedAccounts(user?.linked_accounts);
    setCachedAccountsSummary(did, summary);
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
  privyDid: string
): Promise<string[]> {
  const did = privyDid.trim();
  if (!did) return [];
  const privy = getPrivyClient();
  if (!privy) return [];
  try {
    const user = await privy.users()._get(did);
    const linked = user?.linked_accounts;
    if (!Array.isArray(linked)) return [];
    const out: string[] = [];
    for (const acc of linked) {
      if (
        acc.type === "wallet" &&
        acc.chain_type === "solana" &&
        typeof acc.address === "string" &&
        acc.address.trim()
      ) {
        out.push(acc.address.trim());
      }
    }
    return out;
  } catch {
    return [];
  }
}

export async function verifyPrivyUserOwnsSolanaWallet(
  privyDid: string,
  walletAddress: string
): Promise<boolean> {
  const target = walletAddress.trim();
  if (!target) return false;
  const wallets = await getPrivyUserSolanaWallets(privyDid);
  return wallets.includes(target);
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

/**
 * Resolve all Comment Protocol Privy DIDs matching an email address,
 * including both standalone email accounts and OAuth-linked emails (e.g. Google OAuth).
 */
export async function findPrivyDidsByEmail(email: string): Promise<string[]> {
  const clean = email.trim().toLowerCase();
  if (!clean) return [];
  const privy = getPrivyClient();
  if (!privy) return [];

  const dids = new Set<string>();
  const [directRes, searchRes] = await Promise.allSettled([
    privy.users().getByEmailAddress({ address: clean }),
    privy.users().search({ searchTerm: clean }),
  ]);

  if (directRes.status === "fulfilled") {
    const id = directRes.value?.id;
    if (typeof id === "string" && id.trim()) {
      dids.add(id.trim());
    }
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
  }

  return Array.from(dids);
}

/** Resolve a Comment Protocol Privy DID from an email address (server-to-server L2 handle sync). */
export async function findPrivyDidByEmail(email: string): Promise<string | null> {
  const dids = await findPrivyDidsByEmail(email);
  return dids[0] ?? null;
}

/** Resolve a Comment Protocol Privy DID from a Solana or EVM wallet address. */
export async function findPrivyDidByWallet(wallet: string): Promise<string | null> {
  const clean = wallet.trim();
  if (!clean) return null;
  const privy = getPrivyClient();
  if (!privy) return null;
  try {
    const user = await privy.users().getByWalletAddress({ address: clean });
    return typeof user?.id === "string" && user.id.trim() ? user.id.trim() : null;
  } catch {
    return null;
  }
}
