import { prisma } from "@/lib/prisma";
import { fetchPrivyUserAccountsStrict } from "@/lib/privy";
import { HUMANITY_TIER_VERIFIED_HUMAN } from "@/lib/protocol/humanity";

const EVM_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const DEFAULT_API_BASE_URL = "https://api.passport.xyz";
const DEFAULT_MIN_SCORE = 20;
const HTTP_TIMEOUT_MS = 10_000;
const MAX_WALLETS_TO_CHECK = 5;
/** Bounded fallback expiry (90 days) when upstream omits or returns an invalid expiration timestamp. */
export const GITCOIN_FALLBACK_TTL_MS = 90 * 24 * 60 * 60 * 1000;

export class GitcoinPassportError extends Error {
  readonly statusCode: number;
  readonly code?: string;
  readonly details?: Record<string, unknown>;

  constructor(
    statusCode: number,
    message: string,
    opts?: { code?: string; details?: Record<string, unknown> }
  ) {
    super(message);
    this.name = "GitcoinPassportError";
    this.statusCode = statusCode;
    this.code = opts?.code;
    this.details = opts?.details;
  }
}

export interface GitcoinPassportConfig {
  configured: boolean;
  apiKey: string;
  scorerId: string;
  minScore: number;
  baseUrl: string;
}

export function getGitcoinPassportConfig(): GitcoinPassportConfig {
  const apiKey = (
    process.env.GITCOIN_PASSPORT_API_KEY ||
    process.env.HUMAN_PASSPORT_API_KEY ||
    ""
  ).trim();
  const scorerId = (
    process.env.GITCOIN_PASSPORT_SCORER_ID ||
    process.env.HUMAN_PASSPORT_SCORER_ID ||
    ""
  ).trim();
  const rawMin = Number(
    process.env.GITCOIN_PASSPORT_THRESHOLD ||
      process.env.GITCOIN_PASSPORT_MIN_SCORE ||
      process.env.HUMAN_PASSPORT_MIN_SCORE ||
      DEFAULT_MIN_SCORE
  );
  const minScore =
    Number.isFinite(rawMin) && rawMin > 0 ? rawMin : DEFAULT_MIN_SCORE;
  const baseUrl = (
    process.env.GITCOIN_PASSPORT_API_BASE_URL || DEFAULT_API_BASE_URL
  )
    .trim()
    .replace(/\/+$/, "");

  return {
    configured: Boolean(apiKey && scorerId),
    apiKey,
    scorerId,
    minScore,
    baseUrl,
  };
}

export function isGitcoinPassportConfigured(): boolean {
  return getGitcoinPassportConfig().configured;
}

export function isGitcoinVerificationExpired(
  user?: {
    gitcoinVerified?: boolean | null;
    gitcoinExpiresAt?: Date | string | null;
  } | null,
  nowMs = Date.now()
): boolean {
  if (!user?.gitcoinVerified || !user.gitcoinExpiresAt) return false;
  const expiresMs =
    user.gitcoinExpiresAt instanceof Date
      ? user.gitcoinExpiresAt.getTime()
      : new Date(user.gitcoinExpiresAt).getTime();
  return !Number.isFinite(expiresMs) || expiresMs <= nowMs;
}

export function hasActiveGitcoinVerification(
  user?: {
    gitcoinVerified?: boolean | null;
    gitcoinExpiresAt?: Date | string | null;
  } | null,
  nowMs = Date.now()
): boolean {
  if (!user?.gitcoinVerified) return false;
  if (user.gitcoinExpiresAt) {
    const expiresMs =
      user.gitcoinExpiresAt instanceof Date
        ? user.gitcoinExpiresAt.getTime()
        : new Date(user.gitcoinExpiresAt).getTime();
    if (!Number.isFinite(expiresMs) || expiresMs <= nowMs) {
      return false;
    }
  }
  return true;
}

interface PassportScoreApiResponse {
  address?: string;
  score?: string | number | null;
  passing_score?: boolean;
  threshold?: string | number | null;
  expiration_timestamp?: string | null;
  last_score_timestamp?: string | null;
  error?: string | null;
  detail?: string | null;
}

export interface GitcoinScoreCheckResult {
  address: string;
  score: number;
  threshold: number;
  passing: boolean;
  expiresAt: Date | null;
}

async function fetchPassportScoreForAddress(
  cfg: GitcoinPassportConfig,
  address: string
): Promise<GitcoinScoreCheckResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), HTTP_TIMEOUT_MS);
  const url = `${cfg.baseUrl}/v2/stamps/${encodeURIComponent(cfg.scorerId)}/score/${encodeURIComponent(address)}`;

  try {
    const res = await fetch(url, {
      method: "GET",
      redirect: "error",
      headers: {
        "X-API-KEY": cfg.apiKey,
        Accept: "application/json",
      },
      signal: controller.signal,
    });

    if (res.status === 404) {
      await res.body?.cancel().catch(() => undefined);
      return {
        address: address.toLowerCase(),
        score: 0,
        threshold: cfg.minScore,
        passing: false,
        expiresAt: null,
      };
    }

    const text = await res.text();
    let parsed: PassportScoreApiResponse | null = null;
    try {
      parsed = text ? (JSON.parse(text) as PassportScoreApiResponse) : null;
    } catch {
      parsed = null;
    }

    if (!res.ok) {
      throw new GitcoinPassportError(
        503,
        "Gitcoin Passport verification is temporarily unavailable. Please try again shortly.",
        { code: "GITCOIN_UPSTREAM_UNAVAILABLE" }
      );
    }

    const numericScore = Number(parsed?.score ?? 0);
    const score = Number.isFinite(numericScore)
      ? Math.round(numericScore * 100) / 100
      : 0;
    const rawThreshold = Number(parsed?.threshold ?? cfg.minScore);
    const threshold =
      Number.isFinite(rawThreshold) && rawThreshold > 0
        ? rawThreshold
        : cfg.minScore;
    const effectiveThreshold = Math.max(cfg.minScore, threshold);
    const passing =
      parsed?.passing_score !== false && score >= effectiveThreshold;

    let expiresAt: Date | null = null;
    if (parsed?.expiration_timestamp) {
      const d = new Date(parsed.expiration_timestamp);
      if (Number.isFinite(d.getTime())) {
        expiresAt = d;
      }
    }
    if (passing && !expiresAt) {
      expiresAt = new Date(Date.now() + GITCOIN_FALLBACK_TTL_MS);
    }

    return {
      address: address.toLowerCase(),
      score,
      threshold: effectiveThreshold,
      passing,
      expiresAt,
    };
  } catch (err) {
    if (err instanceof GitcoinPassportError) throw err;
    throw new GitcoinPassportError(
      503,
      "Unable to reach Gitcoin Passport API right now. Please try again shortly.",
      { code: "GITCOIN_UPSTREAM_UNREACHABLE" }
    );
  } finally {
    clearTimeout(timer);
  }
}

export interface CompleteGitcoinVerificationResult {
  ok: true;
  gitcoinVerified: true;
  score: number;
  threshold: number;
  address: string;
  verifiedAt: string;
  expiresAt: string;
}

export async function verifyGitcoinPassportForUser(
  userId: string,
  preferredAddress?: string
): Promise<CompleteGitcoinVerificationResult> {
  const cfg = getGitcoinPassportConfig();
  if (!cfg.configured) {
    throw new GitcoinPassportError(
      503,
      "Gitcoin Passport verification is not configured on this server yet.",
      { code: "GITCOIN_NOT_CONFIGURED" }
    );
  }

  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      privyDid: true,
      ethWalletAddress: true,
      humanityTier: true,
      gitcoinPassportAddress: true,
    },
  });
  if (!user) {
    throw new GitcoinPassportError(404, "User account not found.", {
      code: "USER_NOT_FOUND",
    });
  }

  const existingBoundAddress =
    user.gitcoinPassportAddress?.trim().toLowerCase() || null;

  // Never trust client-supplied wallets; verify ownership strictly via Privy's linked accounts API
  // plus the user's already-verified DB ethWalletAddress.
  const privyRes = await fetchPrivyUserAccountsStrict(user.privyDid, true);
  const ownedSet = new Set<string>();

  if (privyRes.ok) {
    for (const w of privyRes.summary.evmWallets) {
      const clean = w.trim().toLowerCase();
      if (EVM_ADDRESS_RE.test(clean)) ownedSet.add(clean);
    }
  }

  if (user.ethWalletAddress) {
    const cleanDbEth = user.ethWalletAddress.trim().toLowerCase();
    if (EVM_ADDRESS_RE.test(cleanDbEth)) ownedSet.add(cleanDbEth);
  }

  if (ownedSet.size === 0 && (!privyRes.configured || !privyRes.ok)) {
    throw new GitcoinPassportError(
      503,
      "Unable to verify your connected wallets with Privy right now. Please try again shortly.",
      { code: "PRIVY_WALLETS_UNAVAILABLE" }
    );
  }

  let preferredLower: string | null = null;
  if (typeof preferredAddress === "string" && preferredAddress.trim()) {
    const cleanPreferred = preferredAddress.trim().toLowerCase();
    if (!EVM_ADDRESS_RE.test(cleanPreferred)) {
      throw new GitcoinPassportError(
        400,
        "Invalid Ethereum wallet address format.",
        { code: "GITCOIN_INVALID_ADDRESS" }
      );
    }
    if (!ownedSet.has(cleanPreferred)) {
      throw new GitcoinPassportError(
        403,
        "The requested Ethereum wallet is not linked to your account.",
        { code: "GITCOIN_WALLET_NOT_OWNED" }
      );
    }
    if (existingBoundAddress && existingBoundAddress !== cleanPreferred) {
      throw new GitcoinPassportError(
        409,
        "Your account is already verified with a different Gitcoin Passport address.",
        { code: "GITCOIN_ADDRESS_IMMUTABLE" }
      );
    }
    preferredLower = cleanPreferred;
  }

  const orderedWallets = Array.from(ownedSet);
  if (preferredLower) {
    const idx = orderedWallets.indexOf(preferredLower);
    if (idx > 0) {
      orderedWallets.splice(idx, 1);
      orderedWallets.unshift(preferredLower);
    }
  }
  const ethWallets = orderedWallets.slice(0, MAX_WALLETS_TO_CHECK);

  if (ethWallets.length === 0) {
    throw new GitcoinPassportError(
      400,
      "Connect an Ethereum wallet linked to your Gitcoin Passport first, then click Verify Gitcoin Passport.",
      { code: "GITCOIN_NO_ETH_WALLET" }
    );
  }

  const settled = await Promise.allSettled(
    ethWallets.map((addr) => fetchPassportScoreForAddress(cfg, addr))
  );

  const checks: GitcoinScoreCheckResult[] = [];
  const errors: unknown[] = [];
  for (const outcome of settled) {
    if (outcome.status === "fulfilled") {
      checks.push(outcome.value);
    } else {
      errors.push(outcome.reason);
    }
  }

  if (checks.length === 0) {
    const firstErr = errors[0];
    if (firstErr instanceof GitcoinPassportError) {
      throw firstErr;
    }
    throw new GitcoinPassportError(
      503,
      "Unable to reach Gitcoin Passport API right now. Please try again shortly.",
      { code: "GITCOIN_UPSTREAM_UNREACHABLE" }
    );
  }

  const now = new Date();
  const activePassing = checks
    .filter(
      (c) =>
        c.passing && (!c.expiresAt || c.expiresAt.getTime() > now.getTime())
    )
    .sort((a, b) => {
      if (preferredLower) {
        if (a.address === preferredLower && b.address !== preferredLower) {
          return -1;
        }
        if (b.address === preferredLower && a.address !== preferredLower) {
          return 1;
        }
      }
      return b.score - a.score;
    });

  if (activePassing.length === 0) {
    if (errors.length > 0) {
      const firstErr = errors[0];
      if (firstErr instanceof GitcoinPassportError) {
        throw firstErr;
      }
      throw new GitcoinPassportError(
        503,
        "Unable to reach Gitcoin Passport API right now. Please try again shortly.",
        { code: "GITCOIN_UPSTREAM_UNREACHABLE" }
      );
    }

    const expiredPassing = checks
      .filter(
        (c) =>
          c.passing && c.expiresAt && c.expiresAt.getTime() <= now.getTime()
      )
      .sort((a, b) => b.score - a.score);

    if (expiredPassing.length > 0) {
      const topExpired = expiredPassing[0];
      throw new GitcoinPassportError(
        400,
        `Your Gitcoin Passport score for ${topExpired.address.slice(0, 6)}…${topExpired.address.slice(-4)} has expired. Refresh your stamps at app.passport.xyz and retry.`,
        {
          code: "GITCOIN_CREDENTIAL_EXPIRED",
          details: {
            score: topExpired.score,
            threshold: topExpired.threshold,
            address: topExpired.address,
          },
        }
      );
    }

    checks.sort((a, b) => b.score - a.score);
    const best = checks[0];
    throw new GitcoinPassportError(
      400,
      `Your Gitcoin Passport score is ${best.score.toFixed(2)} (need ${best.threshold}+). Add verification stamps at app.passport.xyz for ${best.address.slice(0, 6)}…${best.address.slice(-4)}, then retry.`,
      {
        code: "GITCOIN_SCORE_TOO_LOW",
        details: {
          score: best.score,
          threshold: best.threshold,
          address: best.address,
        },
      }
    );
  }

  const nextTier = Math.max(
    user.humanityTier ?? 0,
    HUMANITY_TIER_VERIFIED_HUMAN
  );

  // M-V4-16: Prevent overwriting an already-bound Gitcoin Passport address with a different address.
  const eligibleCandidates = existingBoundAddress
    ? activePassing.filter((c) => c.address === existingBoundAddress)
    : activePassing;

  if (existingBoundAddress && eligibleCandidates.length === 0) {
    throw new GitcoinPassportError(
      409,
      "Your account is already verified with a different Gitcoin Passport address.",
      { code: "GITCOIN_ADDRESS_IMMUTABLE" }
    );
  }

  for (const candidate of eligibleCandidates) {
    const existingOwner = await prisma.user.findUnique({
      where: { gitcoinPassportAddress: candidate.address },
      select: { id: true },
    });
    if (existingOwner && existingOwner.id !== userId) {
      continue;
    }

    const effectiveExpiresAt =
      candidate.expiresAt ?? new Date(now.getTime() + GITCOIN_FALLBACK_TTL_MS);

    try {
      await prisma.user.update({
        where: { id: userId },
        data: {
          gitcoinVerified: true,
          gitcoinScore: candidate.score,
          gitcoinVerifiedAt: now,
          gitcoinExpiresAt: effectiveExpiresAt,
          gitcoinPassportAddress: candidate.address,
          humanityTier: nextTier,
        },
      });
    } catch (err: unknown) {
      if (
        typeof err === "object" &&
        err !== null &&
        "code" in err &&
        (err as { code?: unknown }).code === "P2002"
      ) {
        continue;
      }
      throw err;
    }

    return {
      ok: true,
      gitcoinVerified: true,
      score: candidate.score,
      threshold: candidate.threshold,
      address: candidate.address,
      verifiedAt: now.toISOString(),
      expiresAt: effectiveExpiresAt.toISOString(),
    };
  }

  throw new GitcoinPassportError(
    409,
    "This Gitcoin Passport wallet is already linked to another account.",
    { code: "GITCOIN_ALREADY_LINKED" }
  );
}
