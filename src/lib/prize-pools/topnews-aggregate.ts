import { prisma } from "@/lib/prisma";

const DEFAULT_TOPNEWS_API_URL = "https://topnews-api-production.up.railway.app";
const LEGACY_CACHE_TTL_MS = 60_000;
const LEGACY_FETCH_TIMEOUT_MS = 2_500;

let legacyCache: { value: bigint; expiresAt: number } | null = null;
let legacyInFlight: Promise<bigint> | null = null;

function getTopNewsApiBase(): string {
  return (
    process.env.TOPNEWS_API_URL?.trim() ||
    process.env.NEXT_PUBLIC_TOPNEWS_API_URL?.trim() ||
    DEFAULT_TOPNEWS_API_URL
  ).replace(/\/+$/, "");
}

/**
 * Fetches the remaining pre-unification TopNews board prize pool TVL (micro-USDC) from
 * TopNews-API (`GET /pools`) with a 60s cache and 2.5s timeout so `/` never blocks.
 */
async function fetchLegacyTopNewsPoolMicroUsdc(): Promise<bigint> {
  const now = Date.now();
  if (legacyCache && legacyCache.expiresAt > now) {
    return legacyCache.value;
  }
  if (legacyInFlight) {
    return legacyInFlight;
  }

  legacyInFlight = (async (): Promise<bigint> => {
    try {
      const res = await fetch(`${getTopNewsApiBase()}/pools`, {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(LEGACY_FETCH_TIMEOUT_MS),
        cache: "no-store",
      });
      if (!res.ok) {
        return legacyCache?.value ?? BigInt(0);
      }
      const data = (await res.json().catch(() => null)) as {
        totalBalanceMicroUsdc?: string;
      } | null;
      const raw = data?.totalBalanceMicroUsdc;
      const parsed =
        typeof raw === "string" && /^\d+$/.test(raw) ? BigInt(raw) : BigInt(0);
      legacyCache = { value: parsed, expiresAt: Date.now() + LEGACY_CACHE_TTL_MS };
      return parsed;
    } catch {
      return legacyCache?.value ?? BigInt(0);
    } finally {
      legacyInFlight = null;
    }
  })();

  return legacyInFlight;
}

/**
 * Returns the combined live USDC balance (micro-USDC) across all 27 TopNews board prize pools:
 * unified Comment Protocol L1 board pools (`topicType = "board"`, `topicKey` starting with `"topnews:"`)
 * plus any remaining legacy board pools draining on TopNews-API.
 */
export async function getTopNewsBoardPoolsTotalMicroUsdc(): Promise<bigint> {
  const [l1Boards, legacyMicro] = await Promise.all([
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
    fetchLegacyTopNewsPoolMicroUsdc(),
  ]);

  let l1Total = BigInt(0);
  for (const b of l1Boards) {
    l1Total += b.solanaBalanceMicroUsdc + b.ethBalanceMicroUsdc;
  }

  return l1Total + legacyMicro;
}
