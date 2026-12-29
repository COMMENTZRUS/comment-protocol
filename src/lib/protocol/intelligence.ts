import { createHash } from "node:crypto";
import { prisma } from "@/lib/prisma";
import { getRedis } from "@/lib/redis";
import { tryLlmTargetSummary } from "./intelligence-llm";

export const MIN_DISTINCT_AUTHORS_FOR_LLM = 5;
export const LLM_COOLDOWN_SECONDS = 30 * 60; // 1800s per-target cooldown independent of latestCommentId
const LLM_TRANSIENT_COOLDOWN_SECONDS = 30; // short 30s backoff when OpenAI transiently fails (M-2)
const LLM_CACHE_TTL_SECONDS = 30 * 60;
const LLM_STALE_CACHE_TTL_SECONDS = 24 * 60 * 60;
const LLM_CACHE_TTL_MS = LLM_CACHE_TTL_SECONDS * 1000;
const LLM_STALE_CACHE_TTL_MS = LLM_STALE_CACHE_TTL_SECONDS * 1000;
const LLM_L1_HYDRATION_TTL_MS = Math.min(60_000, Math.floor(LLM_CACHE_TTL_MS / 4));
const LLM_COOLDOWN_MS = LLM_COOLDOWN_SECONDS * 1000;
const LLM_TRANSIENT_COOLDOWN_MS = LLM_TRANSIENT_COOLDOWN_SECONDS * 1000;
const LLM_MEMORY_CACHE_MAX = 500;

const llmMemoryCache = new Map<string, { value: string; expiresAt: number }>();
const llmCooldownMemory = new Map<string, number>();

export function buildIntelligenceCacheKeys(
  appId: string,
  targetHash: string,
  latestCommentId: string,
): { cacheKey: string; latestKey: string; cooldownKey: string } {
  // M-2: Hash `appId` and use distinct prefixes (`item:` vs `latest:`) to eliminate colon/reserved-name collisions.
  const appHash = createHash("sha256").update(appId, "utf8").digest("hex").slice(0, 16);
  return {
    cacheKey: `intelligence:llm:item:${appHash}:${targetHash}:${latestCommentId}`,
    latestKey: `intelligence:llm:latest:${appHash}:${targetHash}`,
    cooldownKey: `intel:cd:${appHash}:${targetHash}`,
  };
}

export function _clearIntelligenceCachesForTests(): void {
  llmMemoryCache.clear();
  llmCooldownMemory.clear();
}

function getMemoryCachedSummary(key: string): string | null {
  const entry = llmMemoryCache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    llmMemoryCache.delete(key);
    return null;
  }
  return entry.value;
}

function setMemoryCachedSummary(key: string, value: string, ttlMs = LLM_CACHE_TTL_MS): void {
  const now = Date.now();
  if (llmMemoryCache.size >= LLM_MEMORY_CACHE_MAX) {
    for (const [k, v] of llmMemoryCache) {
      if (v.expiresAt <= now) {
        llmMemoryCache.delete(k);
      }
    }
    while (llmMemoryCache.size >= LLM_MEMORY_CACHE_MAX) {
      const oldestKey = llmMemoryCache.keys().next().value;
      if (oldestKey === undefined) break;
      llmMemoryCache.delete(oldestKey);
    }
  }
  // L-1: Delete before set to refresh LRU insertion order.
  llmMemoryCache.delete(key);
  llmMemoryCache.set(key, { value, expiresAt: now + ttlMs });
}

function isMemoryCooldownActive(key: string): boolean {
  const exp = llmCooldownMemory.get(key);
  if (exp === undefined) return false;
  if (exp <= Date.now()) {
    llmCooldownMemory.delete(key);
    return false;
  }
  return true;
}

function setMemoryCooldown(key: string, ttlMs = LLM_COOLDOWN_MS): void {
  const now = Date.now();
  if (llmCooldownMemory.size >= LLM_MEMORY_CACHE_MAX) {
    for (const [k, exp] of llmCooldownMemory) {
      if (exp <= now) {
        llmCooldownMemory.delete(k);
      }
    }
    while (llmCooldownMemory.size >= LLM_MEMORY_CACHE_MAX) {
      const oldestKey = llmCooldownMemory.keys().next().value;
      if (oldestKey === undefined) break;
      llmCooldownMemory.delete(oldestKey);
    }
  }
  // L-1: Delete before set to refresh LRU insertion order.
  llmCooldownMemory.delete(key);
  llmCooldownMemory.set(key, now + ttlMs);
}

async function getStaleTargetSummary(latestKey: string): Promise<string | null> {
  const redis = getRedis();
  if (redis) {
    try {
      const stale = await redis.get(latestKey);
      if (stale) {
        setMemoryCachedSummary(latestKey, stale, LLM_L1_HYDRATION_TTL_MS);
        return stale;
      }
    } catch {
      /* fallback to in-memory cache */
    }
  }
  return getMemoryCachedSummary(latestKey);
}

async function getCachedLlmSummary(
  appId: string,
  targetHash: string,
  latestCommentId: string,
  distinctAuthorCount: number,
  input: {
    urlHint: string;
    commentCount: number;
    verifiedHumanCount: number;
    topBodies: string[];
  },
): Promise<string | null> {
  // M-V4-09: Require >= 5 distinct authors before invoking OpenAI to prevent cheap billing drain.
  if (
    !process.env.OPENAI_API_KEY?.trim() ||
    input.commentCount < 2 ||
    distinctAuthorCount < MIN_DISTINCT_AUTHORS_FOR_LLM ||
    input.topBodies.length === 0
  ) {
    return null;
  }

  const { cacheKey, latestKey, cooldownKey } = buildIntelligenceCacheKeys(
    appId,
    targetHash,
    latestCommentId,
  );
  const redis = getRedis();

  if (redis) {
    try {
      const cached = await redis.get(cacheKey);
      if (cached) {
        setMemoryCachedSummary(cacheKey, cached, LLM_L1_HYDRATION_TTL_MS);
        return cached;
      }
    } catch {
      /* fallback to in-memory cache */
    }
  }
  const memCached = getMemoryCachedSummary(cacheKey);
  if (memCached) return memCached;

  // M-V4-09: Enforce a 30-minute per-target cooldown independent of `latestCommentId` so
  // posting a new comment cannot bust the cache and force repeated OpenAI calls.
  if (isMemoryCooldownActive(cooldownKey)) {
    return getStaleTargetSummary(latestKey);
  }

  if (redis) {
    try {
      const acquired = await redis.set(cooldownKey, "1", "EX", LLM_COOLDOWN_SECONDS, "NX");
      if (acquired !== "OK") {
        setMemoryCooldown(cooldownKey, LLM_L1_HYDRATION_TTL_MS);
        return getStaleTargetSummary(latestKey);
      }
    } catch {
      /* fallback to in-memory cooldown below */
    }
  }
  setMemoryCooldown(cooldownKey);

  const summary = await tryLlmTargetSummary(input);
  if (!summary) {
    // M-2: Do not leave a 30-minute cooldown wedged on transient OpenAI errors; shorten to 30s backoff.
    setMemoryCooldown(cooldownKey, LLM_TRANSIENT_COOLDOWN_MS);
    if (redis) {
      try {
        await redis.set(cooldownKey, "1", "EX", LLM_TRANSIENT_COOLDOWN_SECONDS);
      } catch {
        /* ignore */
      }
    }
    return getStaleTargetSummary(latestKey);
  }

  if (redis) {
    try {
      await Promise.all([
        redis.set(cacheKey, summary, "EX", LLM_CACHE_TTL_SECONDS),
        redis.set(latestKey, summary, "EX", LLM_STALE_CACHE_TTL_SECONDS),
      ]);
    } catch {
      /* fallback to in-memory cache */
    }
  }
  setMemoryCachedSummary(cacheKey, summary, LLM_CACHE_TTL_MS);
  setMemoryCachedSummary(latestKey, summary, LLM_STALE_CACHE_TTL_MS);
  return summary;
}

export type TargetIntelligence = {
  targetHash: string;
  appId: string;
  commentCount: number;
  verifiedHumanCount: number;
  reputationWeightedScore: number;
  controversyScore: number;
  trustScore: number;
  botRisk: "low" | "medium" | "high";
  sentiment: "unknown";
  summary: string | null;
  topArgumentsFor: string[];
  topArgumentsAgainst: string[];
  topCommunityNote: string | null;
  tipCount: number;
};

function botRiskFromRatio(ratio: number): "low" | "medium" | "high" {
  if (ratio >= 0.6) return "low";
  if (ratio >= 0.3) return "medium";
  return "high";
}

function excerpt(body: string, max = 120): string {
  const t = body.trim().replace(/\s+/g, " ");
  return t.length <= max ? t : `${t.slice(0, max - 1)}…`;
}

function buildHeuristicSummary(
  commentCount: number,
  verifiedHumanCount: number,
  topBodies: string[],
): string | null {
  if (commentCount === 0) return null;
  const humanPct = Math.round((verifiedHumanCount / commentCount) * 100);
  const themes = topBodies.slice(0, 3).map((b) => excerpt(b, 80));
  const themePart =
    themes.length > 0 ? ` Recent comments mention: ${themes.join(" · ")}.` : "";
  return `${commentCount} comment${commentCount === 1 ? "" : "s"}, ${humanPct}% from verified humans.${themePart}`;
}

export async function getTargetIntelligence(
  appId: string,
  targetHash: string,
): Promise<TargetIntelligence> {
  const rows = await prisma.protocolComment.findMany({
    where: { appId, targetHash, hidden: false },
    select: {
      id: true,
      body: true,
      upvotes: true,
      downvotes: true,
      score: true,
      createdAt: true,
      userId: true,
      user: { select: { humanityTier: true, protocolReputationScore: true } },
      authorWallet: true,
    },
    orderBy: [{ score: "desc" }, { createdAt: "desc" }],
    take: 200,
  });

  const commentCount = rows.length;
  const verifiedHumanCount = rows.filter((r) => (r.user?.humanityTier ?? 0) >= 1).length;
  const humanRatio = commentCount > 0 ? verifiedHumanCount / commentCount : 0;

  const distinctAuthors = new Set<string>();
  let weightedSum = 0;
  let weightTotal = 0;
  let controversySum = 0;

  for (const row of rows) {
    distinctAuthors.add(row.userId ? `u:${row.userId}` : `w:${row.authorWallet}`);
    const rep = row.user?.protocolReputationScore ?? 0;
    const voteWeight = Math.max(1, row.upvotes - row.downvotes + 1);
    weightedSum += rep * voteWeight;
    weightTotal += voteWeight;
    const totalVotes = row.upvotes + row.downvotes;
    if (totalVotes > 0) {
      controversySum += Math.min(100, (Math.min(row.upvotes, row.downvotes) / totalVotes) * 200);
    }
  }

  const reputationWeightedScore =
    weightTotal > 0 ? Math.round(Math.min(100, weightedSum / weightTotal)) : 0;
  const controversyScore =
    commentCount > 0 ? Math.round(controversySum / commentCount) : 0;
  const trustScore = Math.round(
    reputationWeightedScore * 0.5 + humanRatio * 50 + (commentCount > 0 ? 10 : 0),
  );

  const commentIds = rows.map((r) => r.id);
  const tipCount =
    commentIds.length === 0
      ? 0
      : await prisma.protocolCommentTip.count({
          where: { commentId: { in: commentIds } },
        });

  const helpfulNote = await prisma.protocolCommunityNote.findFirst({
    where: {
      appId,
      status: "helpful",
      comment: { targetHash, hidden: false },
    },
    orderBy: { reputationWeight: "desc" },
    select: { noteBody: true },
  });

  const topBodies = rows
    .slice()
    .sort((a, b) => b.score - a.score)
    .slice(0, 5)
    .map((r) => r.body);

  let latestCommentId = "none";
  let latestCreatedAt = -1;
  for (const row of rows) {
    const ts = row.createdAt.getTime();
    if (ts > latestCreatedAt) {
      latestCreatedAt = ts;
      latestCommentId = row.id;
    }
  }

  const heuristic = buildHeuristicSummary(commentCount, verifiedHumanCount, topBodies);
  const llm =
    (await getCachedLlmSummary(appId, targetHash, latestCommentId, distinctAuthors.size, {
      urlHint: targetHash.slice(0, 16),
      commentCount,
      verifiedHumanCount,
      topBodies,
    })) ?? null;

  return {
    targetHash,
    appId,
    commentCount,
    verifiedHumanCount,
    reputationWeightedScore,
    controversyScore,
    trustScore: Math.min(100, trustScore),
    botRisk: botRiskFromRatio(humanRatio),
    sentiment: "unknown",
    summary: llm ?? heuristic,
    topArgumentsFor: [],
    topArgumentsAgainst: [],
    topCommunityNote: helpfulNote?.noteBody ?? null,
    tipCount,
  };
}
