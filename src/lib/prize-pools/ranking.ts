import { prisma } from "@/lib/prisma";
import {
  apexHostCandidates,
  hostMatchesDomain,
  stripWww,
  targetUrlMatchesHost,
} from "@/lib/hostname";
import { normalizePageUrl } from "@/lib/page-url";
import { categoryTagFromTargetId, isTopNewsHost } from "@/lib/protocol/category";
import { normalizeUrlTarget } from "@/lib/protocol/target";
import {
  getCurrentDailyWindow,
  type PayoutChain,
  type PrizePoolTopicType,
} from "./config";

export type ExternalRankingEntry = {
  userId?: string | null;
  privyDid?: string | null;
  walletAddress?: string | null;
  ethWalletAddress?: string | null;
  username?: string | null;
  score: number;
  postCount?: number;
  commentCount: number;
  og69Verified?: boolean;
  reputationUsdc?: number;
};

export type RankedCommenter = {
  rank: number;
  userId: string;
  username: string | null;
  walletAddress: string | null;
  ethWalletAddress: string | null;
  preferredPayoutChain: PayoutChain;
  score: number;
  postCount?: number;
  commentCount: number;
  og69Verified?: boolean;
  reputationUsdc?: number;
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
      postCount?: number;
      commentCount: number;
      og69Verified?: boolean;
      reputationUsdc?: number;
    }
  >();

  // L2 board prize pools (e.g. TopNews boards: topicType="board", topicKey="topnews:<category>")
  // rank contributors using the authenticated L2 daily ranking snapshot (posts + upvotes + comments)
  // synced into `PoolExternalRanking`.
  if (topicType === "board") {
    const targetEpochDate = window?.since
      ? getCurrentDailyWindow(new Date(window.since.getTime() + 60_000)).epochDate
      : getCurrentDailyWindow().epochDate;

    const poolRow = await prisma.prizePool.findUnique({
      where: { topicType_topicKey: { topicType: "board", topicKey: topicKey.toLowerCase() } },
      select: { id: true },
    });

    if (poolRow) {
      const snapshot = await prisma.poolExternalRanking.findUnique({
        where: { poolId_epochDate: { poolId: poolRow.id, epochDate: targetEpochDate } },
        select: { entries: true },
      });

      const rawEntries = Array.isArray(snapshot?.entries)
        ? (snapshot.entries as unknown as ExternalRankingEntry[])
        : [];

      if (rawEntries.length > 0) {
        const userIds = Array.from(
          new Set(rawEntries.map((e) => e.userId?.trim()).filter((v): v is string => Boolean(v)))
        );
        const privyDids = Array.from(
          new Set(rawEntries.map((e) => e.privyDid?.trim()).filter((v): v is string => Boolean(v)))
        );
        const wallets = Array.from(
          new Set(rawEntries.map((e) => e.walletAddress?.trim()).filter((v): v is string => Boolean(v)))
        );
        const ethWallets = Array.from(
          new Set(
            rawEntries
              .map((e) => e.ethWalletAddress?.trim().toLowerCase())
              .filter((v): v is string => Boolean(v))
          )
        );

        const orFilters: Array<Record<string, unknown>> = [];
        if (userIds.length > 0) orFilters.push({ id: { in: userIds } });
        if (privyDids.length > 0) orFilters.push({ privyDid: { in: privyDids } });
        if (wallets.length > 0) orFilters.push({ walletAddress: { in: wallets } });
        if (ethWallets.length > 0) {
          orFilters.push({ ethWalletAddress: { in: ethWallets } });
        }

        const matchedUsers =
          orFilters.length > 0
            ? await prisma.user.findMany({
                where: { OR: orFilters },
                select: {
                  id: true,
                  privyDid: true,
                  username: true,
                  walletAddress: true,
                  ethWalletAddress: true,
                  preferredPayoutChain: true,
                },
              })
            : [];

        const byId = new Map(matchedUsers.map((u) => [u.id, u]));
        const byPrivy = new Map(matchedUsers.map((u) => [u.privyDid, u]));
        const byWallet = new Map(
          matchedUsers
            .filter((u) => Boolean(u.walletAddress))
            .map((u) => [u.walletAddress as string, u])
        );
        const byEthWallet = new Map(
          matchedUsers
            .filter((u) => Boolean(u.ethWalletAddress))
            .map((u) => [(u.ethWalletAddress as string).toLowerCase(), u])
        );

        for (const entry of rawEntries) {
          const score = Number(entry.score);
          if (!Number.isFinite(score) || score <= 0) continue;

          // Resolve payouts strictly by verified identity (userId, privyDid, walletAddress, or ethWalletAddress);
          // never fall back to mutable cross-app username matching (M-2, L-5).
          const resolvedUser =
            (entry.userId ? byId.get(entry.userId.trim()) : undefined) ??
            (entry.privyDid ? byPrivy.get(entry.privyDid.trim()) : undefined) ??
            (entry.walletAddress ? byWallet.get(entry.walletAddress.trim()) : undefined) ??
            (entry.ethWalletAddress
              ? byEthWallet.get(entry.ethWalletAddress.trim().toLowerCase())
              : undefined);

          if (!resolvedUser) continue;

          const clampedScore = Math.min(1_000_000_000, Math.round(score));
          if (clampedScore <= 0) continue;
          const prev = scoresByUser.get(resolvedUser.id);
          const commentCount = Math.max(0, Math.floor(Number(entry.commentCount) || 0));
          const postCount = Math.max(0, Math.floor(Number(entry.postCount) || 0));
          // Deduplicate repeated snapshot rows for the same user instead of summing duplicates (M-2).
          if (prev) {
            if (clampedScore > prev.score) {
              prev.score = clampedScore;
              prev.commentCount = commentCount;
              prev.postCount = postCount;
            }
          } else {
            scoresByUser.set(resolvedUser.id, {
              userId: resolvedUser.id,
              username: entry.username?.trim() || resolvedUser.username,
              walletAddress: resolvedUser.walletAddress ?? null,
              ethWalletAddress: resolvedUser.ethWalletAddress ?? null,
              preferredPayoutChain:
                resolvedUser.preferredPayoutChain === "ethereum" ? "ethereum" : "solana",
              score: clampedScore,
              postCount,
              commentCount,
              og69Verified: Boolean(entry.og69Verified),
              reputationUsdc:
                typeof entry.reputationUsdc === "number" && Number.isFinite(entry.reputationUsdc)
                  ? entry.reputationUsdc
                  : undefined,
            });
          }
        }
      }
    }
  }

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
      orderBy: { createdAt: "desc" },
      take: 10_000,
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
                { targetDomain: normDomain },
                { targetType: "domain", targetId: { in: domainCandidates } },
                {
                  targetType: "domain",
                  targetId: { endsWith: `.${normDomain}`, mode: "insensitive" },
                },
                {
                  targetDomain: null,
                  targetType: "url",
                  targetId: { contains: normDomain, mode: "insensitive" },
                },
              ],
            },
      orderBy: { createdAt: "desc" },
      take: 10_000,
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
        pc.targetType === "domain" &&
        !hostMatchesDomain(pc.targetId, normDomain)
      ) {
        continue;
      }
      if (
        topicType === "domain" &&
        pc.targetType === "url" &&
        !targetUrlMatchesHost(pc.targetId, normDomain)
      ) {
        continue;
      }
      if (topicType === "domain" && pc.targetType === "url") {
        try {
          const parsedUrl = new URL(pc.targetId);
          if (parsedUrl.port === "0") continue;
        } catch {
          continue;
        }
      }
      // Prevent TopNews board comments/headlines from double-counting inside `domain:topnews.network` (M-3)
      if (
        topicType === "domain" &&
        isTopNewsHost(normDomain) &&
        pc.targetType === "url" &&
        categoryTagFromTargetId(pc.targetId) !== null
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
          // H-V4-18: NEVER fall back to ephemeral delegated session key `pc.authorWallet`;
          // users without a linked persistent `walletAddress` accrue safely off-chain.
          walletAddress: resolvedUser.walletAddress ?? null,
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
    ...(entry.postCount !== undefined ? { postCount: entry.postCount } : {}),
    commentCount: entry.commentCount,
    ...(entry.og69Verified !== undefined ? { og69Verified: entry.og69Verified } : {}),
    ...(entry.reputationUsdc !== undefined ? { reputationUsdc: entry.reputationUsdc } : {}),
    shareBps: perSlotBps,
  }));
}

/**
 * Exact BigInt split for the Top N (default 30) commenters receiving 1% of the pool daily:
 * - Each ranked commenter receives exactly 1/30th of the 1% daily budget (`floor(fullDaily / topN)`),
 *   matching the on-chain Multi-Splitter equal-share (`shares = 1`) allocation with zero Rank #1
 *   unclaimable dust divergence (M-V4-21).
 * - If fewer than 30 commenters exist (N < 30), each gets exactly 1/30th of 1%, and the
 *   remaining (30 - N)/30 stays untouched in the prize pool reserve.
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

  return rows.filter((r) => r.amountMicroUsdc > BigInt(0));
}

export const computeScoreWeightedSplit = computeTopNPoolSplit;
