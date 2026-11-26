import { prisma } from "@/lib/prisma";
import {
  normalizeEthTxHash,
  parseTopicKey,
  type PayoutChain,
  type PrizePoolTopicType,
} from "./config";

export type RankedCommenter = {
  rank: number;
  userId: string;
  username: string | null;
  walletAddress: string | null;
  ethWalletAddress: string | null;
  preferredPayoutChain: PayoutChain;
  score: number;
  commentCount: number;
  shareBps: number; // Out of 10_000 for display
};

export type CommenterAllocation = RankedCommenter & {
  amountMicroUsdc: bigint;
};

const MAX_COMMENTS_FETCH = 5000;
const MAX_COUNTED_COMMENTS_PER_USER = 5;
const COMMUNITY_VOTE_WEIGHT = 10;
const BASE_COMMENT_WEIGHT = 1;

type UserScoreAccumulator = {
  userId: string;
  username: string | null;
  walletAddress: string | null;
  ethWalletAddress: string | null;
  preferredPayoutChain: PayoutChain;
  positiveScores: number[];
  downvotePenalty: number;
  totalComments: number;
};

function extractNormalizedHostFromUrl(raw: string): string | null {
  try {
    const u = new URL(raw);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return u.hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return null;
  }
}

function recordUserCommentScore(
  map: Map<string, UserScoreAccumulator>,
  user: {
    id: string;
    username: string | null;
    walletAddress: string | null;
    ethWalletAddress: string | null;
    preferredPayoutChain: string;
  },
  rawScore: number,
  fallbackWallet?: string | null
) {
  let acc = map.get(user.id);
  if (!acc) {
    acc = {
      userId: user.id,
      username: user.username,
      walletAddress: user.walletAddress ?? fallbackWallet ?? null,
      ethWalletAddress: user.ethWalletAddress,
      preferredPayoutChain:
        user.preferredPayoutChain === "ethereum" ? "ethereum" : "solana",
      positiveScores: [],
      downvotePenalty: 0,
      totalComments: 0,
    };
    map.set(user.id, acc);
  }

  acc.totalComments += 1;
  if (rawScore > 0) {
    acc.positiveScores.push(rawScore);
  } else if (rawScore < 0) {
    acc.downvotePenalty += Math.abs(rawScore);
  }
}

/**
 * Computes anti-spam effective score for a user in a topic:
 * - Caps counted positive comments at MAX_COUNTED_COMMENTS_PER_USER (5) so self-spam farming cannot accumulate unbounded score.
 * - Weights net community votes (score - 1) 10x higher than unvoted base posts so 1 real community upvote beats max unvoted self-spam.
 * - Subtracts penalties for downvoted comments (uncapped) so downvoted spam hurts the author's rank.
 */
function computeEffectiveScore(acc: UserScoreAccumulator): {
  score: number;
  countedComments: number;
} {
  const topPositive = [...acc.positiveScores]
    .sort((a, b) => b - a)
    .slice(0, MAX_COUNTED_COMMENTS_PER_USER);

  let positiveTotal = 0;
  for (const s of topPositive) {
    const communityVotes = Math.max(0, s - 1);
    positiveTotal += communityVotes * COMMUNITY_VOTE_WEIGHT + BASE_COMMENT_WEIGHT;
  }

  const netScore = positiveTotal - acc.downvotePenalty * COMMUNITY_VOTE_WEIGHT;
  return {
    score: netScore,
    countedComments: topPositive.length,
  };
}

/**
 * Fetches and ranks the Top N (default 30) human commenters for any domain or discussion topic.
 * - Filters ProtocolComment strictly to commentKind: "human" (excluding bots/agents).
 * - Uses bounded queries (take: 5000) and canonical topic keys.
 * - Caps counted positive comments per user/topic and penalizes downvoted spam.
 * - Uses deterministic code-point tie-breaking.
 */
export async function getTopCommentersForPool(
  topicType: PrizePoolTopicType,
  rawTopicKey: string,
  topN = 30
): Promise<RankedCommenter[]> {
  const topicKey = parseTopicKey(topicType, rawTopicKey);
  if (!topicKey) return [];

  const limit = Math.max(1, Math.min(100, topN));
  const scoresByUser = new Map<string, UserScoreAccumulator>();

  let whereClause: Record<string, unknown> | null = null;
  if (topicType === "domain") {
    whereClause = {
      domain: { hostname: topicKey },
      mapPlaceId: null,
      starObjectId: null,
      kalshiMarketId: null,
      chainTransactionId: null,
      memeId: null,
      podcastId: null,
    };
  } else if (topicType === "meme") {
    whereClause = { memeId: topicKey };
  } else if (topicType === "place") {
    whereClause = { mapPlace: { placeKey: topicKey } };
  } else if (topicType === "market") {
    whereClause = { kalshiMarket: { ticker: topicKey } };
  } else if (topicType === "podcast") {
    whereClause = { podcastId: topicKey };
  } else if (topicType === "star") {
    whereClause = { starObject: { simbadOid: topicKey } };
  } else if (topicType === "tx") {
    const colonIdx = topicKey.indexOf(":");
    if (colonIdx > 0) {
      const chainId = Number(topicKey.slice(0, colonIdx));
      const rawTxHash = topicKey.slice(colonIdx + 1);
      const txHash = /^0x/i.test(rawTxHash)
        ? normalizeEthTxHash(rawTxHash)
        : rawTxHash;
      if (Number.isInteger(chainId) && chainId > 0 && txHash) {
        whereClause = { chainTransaction: { chainId, txHash } };
      }
    }
  }

  if (whereClause) {
    const comments = await prisma.comment.findMany({
      where: whereClause,
      orderBy: [{ score: "desc" }, { createdAt: "asc" }],
      take: MAX_COMMENTS_FETCH,
      select: {
        userId: true,
        score: true,
        user: {
          select: {
            id: true,
            username: true,
            walletAddress: true,
            ethWalletAddress: true,
            preferredPayoutChain: true,
          },
        },
      },
    });

    for (const c of comments) {
      recordUserCommentScore(scoresByUser, c.user, c.score);
    }
  }

  // Include human ProtocolComment entries (including browser extension comments)
  // Strictly exclude agent/bot comments (`commentKind: "human"`).
  if (topicType === "topic" || topicType === "domain") {
    const normDomain = topicKey; // Already canonicalized & stripped of www.
    const protoComments = await prisma.protocolComment.findMany({
      where:
        topicType === "topic"
          ? {
              hidden: false,
              commentKind: "human",
              OR: [{ targetHash: topicKey }, { targetId: topicKey }],
            }
          : {
              hidden: false,
              commentKind: "human",
              OR: [
                { targetType: "domain", targetId: normDomain },
                { targetType: "domain", targetId: `www.${normDomain}` },
                {
                  targetType: "url",
                  targetId: { startsWith: `https://${normDomain}`, mode: "insensitive" },
                },
                {
                  targetType: "url",
                  targetId: { startsWith: `https://www.${normDomain}`, mode: "insensitive" },
                },
                {
                  targetType: "url",
                  targetId: { startsWith: `http://${normDomain}`, mode: "insensitive" },
                },
                {
                  targetType: "url",
                  targetId: { startsWith: `http://www.${normDomain}`, mode: "insensitive" },
                },
              ],
            },
      orderBy: [{ score: "desc" }, { createdAt: "asc" }],
      take: MAX_COMMENTS_FETCH,
      select: {
        userId: true,
        score: true,
        targetType: true,
        targetId: true,
        authorWallet: true,
        user: {
          select: {
            id: true,
            username: true,
            walletAddress: true,
            ethWalletAddress: true,
            preferredPayoutChain: true,
          },
        },
      },
    });

    // Resolve extension comments where userId was null by looking up verified User.walletAddress
    const missingWallets = [
      ...new Set(
        protoComments
          .filter((pc) => !pc.user && pc.authorWallet)
          .map((pc) => pc.authorWallet)
      ),
    ];
    const walletUserMap = new Map<
      string,
      {
        id: string;
        username: string | null;
        walletAddress: string | null;
        ethWalletAddress: string | null;
        preferredPayoutChain: string;
      }
    >();
    if (missingWallets.length > 0) {
      const matchedUsers = await prisma.user.findMany({
        where: { walletAddress: { in: missingWallets } },
        select: {
          id: true,
          username: true,
          walletAddress: true,
          ethWalletAddress: true,
          preferredPayoutChain: true,
        },
      });
      for (const u of matchedUsers) {
        if (u.walletAddress) walletUserMap.set(u.walletAddress, u);
      }
    }

    for (const pc of protoComments) {
      if (topicType === "domain" && pc.targetType === "url") {
        const parsedHost = extractNormalizedHostFromUrl(pc.targetId);
        // Exact host match (www.-stripped) prevents controlled-subdomain farming (e.g. spam.github.io)
        if (!parsedHost || parsedHost !== normDomain) {
          continue;
        }
      }
      const resolvedUser = pc.user ?? walletUserMap.get(pc.authorWallet) ?? null;
      if (!resolvedUser) continue;

      recordUserCommentScore(scoresByUser, resolvedUser, pc.score, pc.authorWallet);
    }
  }

  const rankedEntries: Array<{
    userId: string;
    username: string | null;
    walletAddress: string | null;
    ethWalletAddress: string | null;
    preferredPayoutChain: PayoutChain;
    score: number;
    commentCount: number;
  }> = [];

  for (const acc of scoresByUser.values()) {
    const { score, countedComments } = computeEffectiveScore(acc);
    if (score <= 0 || countedComments <= 0) continue;
    rankedEntries.push({
      userId: acc.userId,
      username: acc.username,
      walletAddress: acc.walletAddress,
      ethWalletAddress: acc.ethWalletAddress,
      preferredPayoutChain: acc.preferredPayoutChain,
      score,
      commentCount: countedComments,
    });
  }

  const sorted = rankedEntries
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (b.commentCount !== a.commentCount) return b.commentCount - a.commentCount;
      // Deterministic ASCII/UTF-16 code-point tie-breaking
      if (a.userId < b.userId) return -1;
      if (a.userId > b.userId) return 1;
      return 0;
    })
    .slice(0, limit);

  const perSlotBps = Math.round(10_000 / limit);

  return sorted.map((entry, idx) => ({
    rank: idx + 1,
    userId: entry.userId,
    username: entry.username,
    walletAddress: entry.walletAddress,
    ethWalletAddress: entry.ethWalletAddress,
    preferredPayoutChain: entry.preferredPayoutChain,
    score: entry.score,
    commentCount: entry.commentCount,
    shareBps: perSlotBps,
  }));
}

/**
 * Exact BigInt split for the Top N (default 30) commenters receiving 1% of the pool daily:
 * - Each ranked commenter receives 1/30th of the 1% daily budget (`floor(fullDaily / topN)`).
 * - If fewer than 30 commenters exist (N < 30), each gets exactly 1/30th of 1%, and the
 *   remaining (30 - N)/30 stays untouched in the prize pool reserve.
 * - If all 30 slots are filled (N === 30), any sub-cent rounding dust (< 30 micro-USDC)
 *   goes to rank #1 so sum(allocations) === exact 1% daily budget.
 */
export function computeTopNPoolSplit(
  ranked: RankedCommenter[],
  fullDailyPayoutMicroUsdc: bigint,
  topN = 30
): CommenterAllocation[] {
  if (ranked.length === 0 || fullDailyPayoutMicroUsdc <= BigInt(0)) return [];
  const slots = BigInt(Math.max(1, topN));
  const perSlot = fullDailyPayoutMicroUsdc / slots;
  if (perSlot <= BigInt(0)) return [];

  const eligible = ranked.slice(0, Math.max(1, topN));
  const rows: CommenterAllocation[] = eligible.map((r) => ({
    ...r,
    amountMicroUsdc: perSlot,
  }));

  if (rows.length === Number(slots)) {
    const dust = fullDailyPayoutMicroUsdc - perSlot * slots;
    if (dust > BigInt(0)) {
      rows[0].amountMicroUsdc += dust;
    }
  }

  return rows.filter((r) => r.amountMicroUsdc > BigInt(0));
}

export const computeScoreWeightedSplit = computeTopNPoolSplit;
