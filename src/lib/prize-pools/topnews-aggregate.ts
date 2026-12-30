import { prisma } from "@/lib/prisma";

const DEFAULT_TOPNEWS_API_URL = "https://topnews-api-production.up.railway.app";
const LEGACY_CACHE_TTL_MS = 60_000;
const LEGACY_FETCH_TIMEOUT_MS = 2_500;

type TopNewsRemoteStats = {
  legacyMicroUsdc: bigint;
  memberCount: number;
};

let legacyCache: { value: TopNewsRemoteStats; expiresAt: number } | null = null;
let legacyInFlight: Promise<TopNewsRemoteStats> | null = null;

function getTopNewsApiBase(): string {
  return (
    process.env.TOPNEWS_API_URL?.trim() ||
    process.env.NEXT_PUBLIC_TOPNEWS_API_URL?.trim() ||
    DEFAULT_TOPNEWS_API_URL
  ).replace(/\/+$/, "");
}

function parsePositiveInt(val: unknown): number {
  return typeof val === "number" && Number.isFinite(val) && val > 0
    ? Math.floor(val)
    : 0;
}

/**
 * Fetches pre-unification TopNews board prize pool TVL (micro-USDC) and registered member count
 * from TopNews-API (`GET /pools`, with `/wallets/leaderboard` fallback for member count if older
 * API builds omit `memberCount`) with a 60s cache and 2.5s timeout so `/` never blocks.
 */
async function fetchLegacyTopNewsRemoteStats(): Promise<TopNewsRemoteStats> {
  const now = Date.now();
  if (legacyCache && legacyCache.expiresAt > now) {
    return legacyCache.value;
  }
  if (legacyInFlight) {
    return legacyInFlight;
  }

  legacyInFlight = (async (): Promise<TopNewsRemoteStats> => {
    const fallback = legacyCache?.value ?? { legacyMicroUsdc: BigInt(0), memberCount: 0 };
    try {
      const base = getTopNewsApiBase();
      const res = await fetch(`${base}/pools`, {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(LEGACY_FETCH_TIMEOUT_MS),
        cache: "no-store",
      });
      if (!res.ok) {
        return fallback;
      }
      const data = (await res.json().catch(() => null)) as {
        totalBalanceMicroUsdc?: string;
        memberCount?: unknown;
      } | null;
      const raw = data?.totalBalanceMicroUsdc;
      const legacyMicroUsdc =
        typeof raw === "string" && /^\d+$/.test(raw) ? BigInt(raw) : BigInt(0);
      let memberCount = parsePositiveInt(data?.memberCount);

      if (memberCount === 0) {
        try {
          const lbRes = await fetch(`${base}/wallets/leaderboard`, {
            headers: { Accept: "application/json" },
            signal: AbortSignal.timeout(LEGACY_FETCH_TIMEOUT_MS),
            cache: "no-store",
          });
          if (lbRes.ok) {
            const lb = (await lbRes.json().catch(() => null)) as {
              byReputation?: Array<{ username?: string }>;
              byKarma?: Array<{ username?: string }>;
              byTipsEarned?: Array<{ username?: string }>;
            } | null;
            const seen = new Set<string>();
            for (const list of [lb?.byReputation, lb?.byKarma, lb?.byTipsEarned]) {
              if (!Array.isArray(list)) continue;
              for (const row of list) {
                if (typeof row?.username === "string" && row.username.trim()) {
                  seen.add(row.username.trim().toLowerCase());
                }
              }
            }
            memberCount = seen.size;
          }
        } catch {
          // Best-effort fallback
        }
      }

      const next: TopNewsRemoteStats = { legacyMicroUsdc, memberCount };
      legacyCache = { value: next, expiresAt: Date.now() + LEGACY_CACHE_TTL_MS };
      return next;
    } catch {
      return fallback;
    } finally {
      legacyInFlight = null;
    }
  })();

  return legacyInFlight;
}

/**
 * Returns the combined live USDC balance (micro-USDC) across all 27 TopNews board prize pools
 * plus the live registered TopNews member count.
 */
export async function getTopNewsAggregateMetrics(): Promise<{
  totalMicroUsdc: bigint;
  memberCount: number;
}> {
  const [l1Boards, remote] = await Promise.all([
    prisma.prizePool
      .findMany({
        where: {
          topicType: "board",
          topicKey: { startsWith: "topnews:" },
        },
        select: {
          solanaBalanceMicroUsdc: true,
          ethBalanceMicroUsdc: true,
        },
      })
      .catch(() => []),
    fetchLegacyTopNewsRemoteStats(),
  ]);

  let l1Total = BigInt(0);
  for (const b of l1Boards) {
    l1Total += b.solanaBalanceMicroUsdc + b.ethBalanceMicroUsdc;
  }

  return {
    totalMicroUsdc: l1Total + remote.legacyMicroUsdc,
    memberCount: remote.memberCount,
  };
}

/**
 * Returns the combined live USDC balance (micro-USDC) across all 27 TopNews board prize pools:
 * unified Comment Protocol L1 board pools (`topicType = "board"`, `topicKey` starting with `"topnews:"`)
 * plus any remaining legacy board pools draining on TopNews-API.
 */
export async function getTopNewsBoardPoolsTotalMicroUsdc(): Promise<bigint> {
  const metrics = await getTopNewsAggregateMetrics();
  return metrics.totalMicroUsdc;
}
