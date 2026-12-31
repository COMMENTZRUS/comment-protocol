import {
  computeUserBadges,
  toEarnedEmojiBadges,
  type EarnedEmojiBadge,
  type UserBadgesResponse,
} from "@/lib/badges";
import { prisma } from "@/lib/prisma";
import {
  EXCLUDE_HEADLINE_MIRROR_WHERE,
  isPrivateTopNewsBoardTarget,
  PRIVATE_TOPNEWS_BOARDS,
} from "@/lib/protocol/category";
import { isValidUsername, normalizeUsername } from "@/lib/username";

export type UserCommentHistoryItem = {
  id: string;
  body: string;
  createdAt: string;
  score: number;
  parentId: string | null;
  threadTitle: string;
  threadUrl: string;
};

type CommentWithThreads = {
  id: string;
  body: string;
  createdAt: Date;
  score: number;
  parentId: string | null;
  pageUrl: string | null;
  domainId: string | null;
  memeId: string | null;
  podcastId: string | null;
  mapPlaceId: string | null;
  starObjectId: string | null;
  kalshiMarketId: string | null;
  chainTransactionId: string | null;
  domain: { hostname: string } | null;
  meme: { id: string; title: string } | null;
  podcast: { id: string; title: string; sourceUrl: string } | null;
  mapPlace: { lat: number; lng: number; label: string } | null;
  starObject: { simbadOid: string; mainId: string } | null;
  kalshiMarket: { ticker: string; title: string } | null;
  chainTransaction: { chainId: number; txHash: string; label: string } | null;
};

function threadMeta(row: CommentWithThreads): { threadTitle: string; threadUrl: string } | null {
  const id = row.id;
  if (row.domainId && row.domain) {
    const hostname = row.domain.hostname;
    const q = new URLSearchParams();
    if (row.pageUrl) q.set("url", row.pageUrl);
    return {
      threadTitle: row.pageUrl ? `On page: ${row.pageUrl}` : `On thread: ${hostname}`,
      threadUrl: `/thread/${encodeURIComponent(hostname)}${
        q.toString() ? `?${q.toString()}` : ""
      }#c-${id}`,
    };
  }
  if (row.memeId && row.meme) {
    return {
      threadTitle: `On meme: ${row.meme.title}`,
      threadUrl: `/memes?meme=${encodeURIComponent(row.meme.id)}#c-${id}`,
    };
  }
  if (row.podcastId && row.podcast) {
    const p = row.podcast;
    const title = p.title?.trim() || p.sourceUrl;
    return {
      threadTitle: `On podcast: ${title}`,
      threadUrl: `/podcasts?id=${encodeURIComponent(p.id)}#c-${id}`,
    };
  }
  if (row.mapPlaceId && row.mapPlace) {
    const p = row.mapPlace;
    const q = new URLSearchParams({
      lat: String(p.lat),
      lng: String(p.lng),
    });
    if (p.label?.trim()) q.set("label", p.label.trim());
    const title = p.label?.trim() || `${p.lat.toFixed(5)}, ${p.lng.toFixed(5)}`;
    return {
      threadTitle: `On place: ${title}`,
      threadUrl: `/locations?${q.toString()}#c-${id}`,
    };
  }
  if (row.starObjectId && row.starObject) {
    const s = row.starObject;
    return {
      threadTitle: `On star: ${s.mainId}`,
      threadUrl: `/stars?oid=${encodeURIComponent(s.simbadOid)}#c-${id}`,
    };
  }
  if (row.kalshiMarketId && row.kalshiMarket) {
    const k = row.kalshiMarket;
    const title = k.title?.trim() || k.ticker;
    return {
      threadTitle: `On market: ${title}`,
      threadUrl: `/markets?ticker=${encodeURIComponent(k.ticker)}#c-${id}`,
    };
  }
  if (row.chainTransactionId && row.chainTransaction) {
    const t = row.chainTransaction;
    const label = t.label?.trim() || `${t.chainId}:${t.txHash.slice(0, 10)}…`;
    const q = new URLSearchParams({
      chain: String(t.chainId),
      hash: t.txHash,
    });
    return {
      threadTitle: `On transaction: ${label}`,
      threadUrl: `/txs?${q.toString()}#c-${id}`,
    };
  }
  return null;
}

export type UserPublicProfile = {
  id: string;
  username: string;
  about: string | null;
  karma: number;
  reputationMicroUsdc: string;
  reputationUsdc: number;
  humanityVerified: boolean;
  gitcoinVerified: boolean;
  gitcoinScore: number | null;
  og69Verified: boolean;
  streakDays: number;
  totalComments: number;
  earnedBadges: EarnedEmojiBadge[];
  badgeCatalog: UserBadgesResponse;
  createdAt: string;
  comments: UserCommentHistoryItem[];
};

type ProtocolCommentHistoryRow = {
  id: string;
  body: string;
  createdAt: Date;
  score: number;
  parentId: string | null;
  appId: string;
  targetType: string;
  targetId: string;
  categoryTag: string | null;
};

function isPrivateCategoryTag(tag: string | null | undefined): boolean {
  if (!tag) return false;
  const slug = tag.trim().toLowerCase().replace(/[^a-z0-9-]+/g, "-");
  return PRIVATE_TOPNEWS_BOARDS.has(slug);
}

function protocolThreadMeta(
  row: ProtocolCommentHistoryRow,
): { threadTitle: string; threadUrl: string } | null {
  if (isPrivateTopNewsBoardTarget(row.targetId) || isPrivateCategoryTag(row.categoryTag)) {
    return null;
  }
  const trimmed = (row.targetId ?? "").trim();
  if (trimmed && !/[\x00-\x1f\x7f\\]/.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
        if (host === "topnews.network") {
          const rewrittenPath = parsed.pathname.replace(/\/headline\/([^/?#]+)/i, "/item/$1");
          const safeUrl = `https://topnews.network${rewrittenPath}${parsed.search}#c-${encodeURIComponent(row.id)}`;
          return {
            threadTitle: row.categoryTag
              ? `On TopNews (${row.categoryTag})`
              : `On TopNews: ${rewrittenPath}`,
            threadUrl: safeUrl,
          };
        }
        return {
          threadTitle: `On page: ${host}${parsed.pathname === "/" ? "" : parsed.pathname}`,
          threadUrl: `/thread/${encodeURIComponent(host)}?url=${encodeURIComponent(trimmed)}#c-${encodeURIComponent(row.id)}`,
        };
      }
    } catch {
      // Non-URL targetId falls through below
    }
  }
  const fallbackLabel = row.categoryTag?.trim() || trimmed || row.appId;
  return {
    threadTitle: `On ${fallbackLabel}`,
    threadUrl: `/api/v1/comment/${encodeURIComponent(row.id)}`,
  };
}

/**
 * Returns public profile + comment history for users with a registered username.
 * Username must already be normalized + valid per `isValidUsername`.
 */
export async function getUserPublicProfile(
  rawUsername: string
): Promise<UserPublicProfile | null> {
  const username = normalizeUsername(rawUsername);
  if (!isValidUsername(username)) return null;

  const user = await prisma.user.findUnique({
    where: { username },
    select: {
      id: true,
      username: true,
      about: true,
      karma: true,
      reputationMicroUsdc: true,
      walletAddress: true,
      ethWalletAddress: true,
      createdAt: true,
    },
  });
  if (!user || !user.username) return null;

  const userWallets = [user.walletAddress, user.ethWalletAddress].filter(
    (w): w is string => Boolean(w && w.trim()),
  );

  const [rows, protocolRows, badgeCatalog] = await Promise.all([
    prisma.comment.findMany({
      where: { userId: user.id },
      select: {
        id: true,
        body: true,
        createdAt: true,
        score: true,
        parentId: true,
        pageUrl: true,
        domainId: true,
        memeId: true,
        podcastId: true,
        mapPlaceId: true,
        starObjectId: true,
        kalshiMarketId: true,
        chainTransactionId: true,
        domain: { select: { hostname: true } },
        meme: { select: { id: true, title: true } },
        podcast: { select: { id: true, title: true, sourceUrl: true } },
        mapPlace: { select: { lat: true, lng: true, label: true } },
        starObject: { select: { simbadOid: true, mainId: true } },
        kalshiMarket: { select: { ticker: true, title: true } },
        chainTransaction: { select: { chainId: true, txHash: true, label: true } },
      },
      orderBy: { createdAt: "desc" },
      take: 500,
    }),
    typeof prisma.protocolComment?.findMany === "function"
      ? prisma.protocolComment.findMany({
          where: {
            hidden: false,
            authorDeletedAt: null,
            ...EXCLUDE_HEADLINE_MIRROR_WHERE,
            ...(userWallets.length > 0
              ? {
                  OR: [
                    { userId: user.id },
                    { userId: null, authorWallet: { in: userWallets } },
                  ],
                }
              : { userId: user.id }),
          },
          select: {
            id: true,
            body: true,
            createdAt: true,
            score: true,
            parentId: true,
            appId: true,
            targetType: true,
            targetId: true,
            categoryTag: true,
          },
          orderBy: { createdAt: "desc" },
          take: 500,
        })
      : Promise.resolve([] as ProtocolCommentHistoryRow[]),
    computeUserBadges(user.id, { includePrivy: true }),
  ]);

  const seenIds = new Set<string>();
  const comments: UserCommentHistoryItem[] = [];
  for (const row of rows) {
    const meta = threadMeta(row);
    if (!meta || seenIds.has(row.id)) continue;
    seenIds.add(row.id);
    comments.push({
      id: row.id,
      body: row.body,
      createdAt: row.createdAt.toISOString(),
      score: row.score,
      parentId: row.parentId,
      threadTitle: meta.threadTitle,
      threadUrl: meta.threadUrl,
    });
  }

  for (const row of protocolRows ?? []) {
    const meta = protocolThreadMeta(row);
    if (!meta || seenIds.has(row.id)) continue;
    seenIds.add(row.id);
    comments.push({
      id: row.id,
      body: row.body,
      createdAt: row.createdAt.toISOString(),
      score: row.score,
      parentId: row.parentId,
      threadTitle: meta.threadTitle,
      threadUrl: meta.threadUrl,
    });
  }

  comments.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  if (comments.length > 500) {
    comments.length = 500;
  }

  return {
    id: user.id,
    username: user.username,
    about: user.about ?? null,
    karma: user.karma,
    reputationMicroUsdc: user.reputationMicroUsdc.toString(),
    // M-V4-17: Use badgeCatalog.reputationUsdc consistently (includes OG69 +$100k boost).
    reputationUsdc: badgeCatalog.reputationUsdc,
    humanityVerified: badgeCatalog.humanityVerified,
    gitcoinVerified: badgeCatalog.gitcoinVerified,
    gitcoinScore: badgeCatalog.gitcoinScore,
    og69Verified: badgeCatalog.og69Verified,
    streakDays: badgeCatalog.streakDays,
    totalComments: badgeCatalog.totalComments,
    earnedBadges: toEarnedEmojiBadges(badgeCatalog.badges),
    badgeCatalog,
    createdAt: user.createdAt.toISOString(),
    comments,
  };
}
