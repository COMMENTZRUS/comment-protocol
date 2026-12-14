import { prisma } from "@/lib/prisma";
import {
  apexHostCandidates,
  stripWww,
  targetUrlMatchesHost,
} from "@/lib/hostname";
import { normalizePageUrl } from "@/lib/page-url";
import { normalizeUrlTarget } from "@/lib/protocol/target";
import type { PayoutChain, PrizePoolTopicType } from "./config";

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

export type RankingTimeWindow = {
  since: Date;
  until?: Date;
};

/**
 * Fetches and ranks the Top N (default 30) commenters of the day for any domain or topic.
 * When `window` is provided, only comments posted within `[window.since, window.until)` count
 * toward that day's Top 30 split (daily cutoff: 3:00 AM EST / Midnight PST = 08:00 UTC).
 */
export async function getTopCommentersForPool(
  topicType: PrizePoolTopicType,
  topicKey: string,
  topN = 30,
  window?: RankingTimeWindow
): Promise<RankedCommenter[]> {
  const limit = Math.max(1, Math.min(100, topN));
  const createdAtFilter = window
    ? {
        gte: window.since,
        ...(window.until ? { lt: window.until } : {}),
      }
    : undefined;
  const scoresByUser = new Map<
    string,
    {
      userId: string;
      username: string | null;
      walletAddress: string | null;
      ethWalletAddress: string | null;
      preferredPayoutChain: PayoutChain;
      score: number;
      commentCount: number;
    }
  >();

  let whereClause: Record<string, unknown> | null = null;
  if (topicType === "domain") {
    whereClause = {
      domain: { hostname: topicKey.toLowerCase() },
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
    const [chainStr, txHash] = topicKey.split(":");
    const chainId = Number(chainStr);
    if (Number.isInteger(chainId) && txHash) {
      whereClause = { chainTransaction: { chainId, txHash } };
    }
  } else if (topicType === "topic") {
    // If this topic pool is scoped to a specific page URL (e.g. from the browser
    // extension "This Page" prize pool), also rank web/embed Comment rows on that pageUrl.
    const poolRow = await prisma.prizePool.findUnique({
      where: { topicType_topicKey: { topicType: "topic", topicKey } },
      select: { label: true },
    });
    const urlCandidates = new Set<string>();
    const rawPageUrl = normalizePageUrl(poolRow?.label);
    if (rawPageUrl) {
      urlCandidates.add(rawPageUrl);
      urlCandidates.add(normalizeUrlTarget(rawPageUrl));
    }
    const rawKeyUrl = normalizePageUrl(topicKey);
    if (rawKeyUrl) {
      urlCandidates.add(rawKeyUrl);
      urlCandidates.add(normalizeUrlTarget(rawKeyUrl));
    }
    if (urlCandidates.size > 0) {
      whereClause = { pageUrl: { in: [...urlCandidates] } };
    }
  }

  if (whereClause) {
    const comments = await prisma.comment.findMany({
      where: {
        ...whereClause,
        ...(createdAtFilter ? { createdAt: createdAtFilter } : {}),
      },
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
      if (c.score <= 0) continue;
      const existing = scoresByUser.get(c.userId);
      if (existing) {
        existing.score += c.score;
        existing.commentCount += 1;
      } else {
        scoresByUser.set(c.userId, {
          userId: c.user.id,
          username: c.user.username,
          walletAddress: c.user.walletAddress,
          ethWalletAddress: c.user.ethWalletAddress,
          preferredPayoutChain:
            c.user.preferredPayoutChain === "ethereum" ? "ethereum" : "solana",
          score: c.score,
          commentCount: 1,
        });
      }
    }
  }

  // Also include ProtocolComment entries (including Chrome/Brave/Firefox browser
  // extension comments posted with targetType="url" on any page of this domain!)
  if (topicType === "topic" || topicType === "domain") {
    const normDomain = stripWww(topicKey);
    const domainCandidates = apexHostCandidates(normDomain);
    const protoComments = await prisma.protocolComment.findMany({
      where:
        topicType === "topic"
          ? {
              hidden: false,
              ...(createdAtFilter ? { createdAt: createdAtFilter } : {}),
              OR: [{ targetHash: topicKey }, { targetId: topicKey }],
            }
          : {
              hidden: false,
              ...(createdAtFilter ? { createdAt: createdAtFilter } : {}),
              OR: [
                { targetType: "domain", targetId: { in: domainCandidates } },
                {
                  targetType: "url",
                  targetId: { contains: normDomain, mode: "insensitive" },
                },
              ],
            },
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

    // Resolve any extension comments where userId was null by looking up User.walletAddress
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
      if (pc.score <= 0) continue;
      if (
        topicType === "domain" &&
        pc.targetType === "url" &&
        !targetUrlMatchesHost(pc.targetId, normDomain)
      ) {
        continue;
      }
      const resolvedUser = pc.user ?? walletUserMap.get(pc.authorWallet) ?? null;
      if (!resolvedUser) continue;

      const existing = scoresByUser.get(resolvedUser.id);
      if (existing) {
        existing.score += pc.score;
        existing.commentCount += 1;
      } else {
        scoresByUser.set(resolvedUser.id, {
          userId: resolvedUser.id,
          username: resolvedUser.username,
          walletAddress: resolvedUser.walletAddress ?? pc.authorWallet,
          ethWalletAddress: resolvedUser.ethWalletAddress,
          preferredPayoutChain:
            resolvedUser.preferredPayoutChain === "ethereum"
              ? "ethereum"
              : "solana",
          score: pc.score,
          commentCount: 1,
        });
      }
    }
  }

  // Deterministic ZK-ready sort: (score DESC, commentCount DESC, wallet ASC)
  // Uses ASCII code-point ordering (< / >) so TypeScript and Rust ZK guest match byte-for-byte.
  const sorted = [...scoresByUser.values()]
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (b.commentCount !== a.commentCount) return b.commentCount - a.commentCount;
      const keyA = a.walletAddress || a.ethWalletAddress || a.userId;
      const keyB = b.walletAddress || b.ethWalletAddress || b.userId;
      return keyA < keyB ? -1 : keyA > keyB ? 1 : 0;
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
