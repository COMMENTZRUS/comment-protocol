import { prisma } from "@/lib/prisma";
import { getRedis } from "@/lib/redis";
import {
  hasActiveGitcoinVerification,
  isGitcoinPassportConfigured,
} from "@/lib/poh/gitcoin-passport";
import {
  hasActiveHumanityVerification,
  isHumanityConfigured,
} from "@/lib/poh/humanity-protocol";
import {
  fetchPrivyUserAccountsStrict,
  type PrivyUserAccountsSummary,
} from "@/lib/privy";
import {
  computeStreakSummaryFromTimestamps,
  computeUserStreaksBatch,
} from "@/lib/streak";
import { OG69_REPUTATION_BOOST_MICRO_USDC } from "@/lib/protocol/reputation-leaf";

/**
 * Legacy karma-score badge shape retained for backwards compatibility with
 * existing `/api/me` callers.
 */
export type EarnedBadge = {
  key: string;
  label: string;
  emoji: string;
};

const LEGACY_BADGE_RULES: Array<{ minScore: number; badge: EarnedBadge }> = [
  { minScore: 650, badge: { key: "pseudonymous-veteran", label: "Pseudonymous Veteran", emoji: "🎭" } },
  { minScore: 520, badge: { key: "trusted-moderator", label: "Trusted Moderator", emoji: "⚖️" } },
  { minScore: 420, badge: { key: "community-guardian", label: "Community Guardian", emoji: "🛡️" } },
  { minScore: 300, badge: { key: "source-master", label: "Source Master", emoji: "📚🔗" } },
  { minScore: 240, badge: { key: "domain-expert", label: "Domain Expert", emoji: "🧠" } },
  { minScore: 180, badge: { key: "fact-checker", label: "Fact Checker", emoji: "✔️🔍" } },
  { minScore: 90, badge: { key: "insightful-analyst", label: "Insightful Analyst", emoji: "💡" } },
  { minScore: 60, badge: { key: "top-commenter", label: "Top Commenter", emoji: "💬⭐" } },
  { minScore: 15, badge: { key: "clear-communicator", label: "Clear Communicator", emoji: "🧾" } },
  { minScore: 5, badge: { key: "verified-human", label: "Verified Human", emoji: "🧍‍♂️✔️" } },
];

export function getEarnedBadges(score: number): EarnedBadge[] {
  const normalizedScore = Number.isFinite(score) ? Math.max(0, score) : 0;
  return LEGACY_BADGE_RULES.filter((rule) => normalizedScore >= rule.minScore).map(
    (rule) => rule.badge,
  );
}

// ── Unified TopNews-Parity Badge Catalog Types ──────────────────────────────

export type BadgeCategory =
  | "identity"
  | "comments"
  | "reputation"
  | "economy"
  | "community";

export type BadgeRarity = "common" | "uncommon" | "rare" | "epic" | "legendary";

export type BadgeActionType =
  | "humanity"
  | "gitcoin"
  | "wallet"
  | "x"
  | "fund"
  | "bio";

export interface BadgeAction {
  label: string;
  type: BadgeActionType;
}

export interface BadgeProgress {
  current: number;
  target: number;
  unit: string;
}

export interface EarnedEmojiBadge {
  id: string;
  emoji: string;
  name: string;
  description: string;
  category: BadgeCategory;
  rarity: BadgeRarity;
}

export interface UserBadgeItem {
  id: string;
  name: string;
  emoji: string;
  category: BadgeCategory;
  description: string;
  howToEarn: string;
  rarity: BadgeRarity;
  unlocked: boolean;
  progress?: BadgeProgress;
  action?: BadgeAction;
}

export interface UserBadgesResponse {
  username: string | null;
  badges: UserBadgeItem[];
  unlockedCount: number;
  totalCount: number;
  streakDays: number;
  longestStreakDays: number;
  totalComments: number;
  karma: number;
  reputationUsdc: number;
  twitterConnected: boolean;
  twitterUsername: string | null;
  walletConnected: boolean;
  humanityVerified: boolean;
  humanityVerifiedAt: string | null;
  humanityConfigured: boolean;
  gitcoinVerified: boolean;
  gitcoinScore: number | null;
  gitcoinVerifiedAt: string | null;
  gitcoinConfigured: boolean;
  og69Verified: boolean;
}

export interface CommenterBadgeSummary {
  userId: string | null;
  username: string | null;
  reputationUsdc: number;
  humanityVerified: boolean;
  gitcoinVerified: boolean;
  og69Verified: boolean;
  streakDays: number;
  badges: EarnedEmojiBadge[];
}

export interface UserBadgeMetrics {
  twitterConnected: boolean;
  walletConnected: boolean;
  hasSolanaWallet: boolean;
  hasEthereumWallet: boolean;
  humanityVerified: boolean;
  gitcoinVerified: boolean;
  usdcWalletFunded: boolean;
  onChainPassport: boolean;
  og69Verified: boolean;
  hasBioAndEmail: boolean;
  totalComments: number;
  karma: number;
  reputationUsdc: number;
  tipsSentCount: number;
  tipsSentUsdc: number;
  tipsReceivedCount: number;
  bountiesWonCount: number;
  bountiesSponsoredCount: number;
  poolEarningsCount: number;
  poolDonationsCount: number;
  submissionsCount: number;
  maxStoryPoints: number;
  distinctHubsCount: number;
  votesCastCount: number;
  bestStreakDays: number;
}

/** $1.00 USDC in 6-decimal micro-USDC (matches TopNews's 100-cent funded threshold). */
export const MIN_FUNDED_MICRO_USDC = BigInt(1_000_000);
const FORCE_INCLUDE_PLACEHOLDER_PREFIX = "did:solana:force:";

export function microUsdcToUsdc(
  microUsdc: bigint | number | string | null | undefined,
): number {
  if (microUsdc == null) return 0;
  let num: number;
  if (typeof microUsdc === "bigint") {
    num = Number(microUsdc) / 1_000_000;
  } else if (typeof microUsdc === "number") {
    num = microUsdc / 1_000_000;
  } else {
    const parsed = Number(microUsdc);
    num = Number.isFinite(parsed) ? parsed / 1_000_000 : 0;
  }
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.round(num * 100) / 100;
}

function clampNonNegative(n: number): number {
  return Number.isFinite(n) ? Math.max(0, n) : 0;
}

function round2(n: number): number {
  return Math.round(clampNonNegative(n) * 100) / 100;
}

function absBigInt(v: bigint): bigint {
  return v < BigInt(0) ? -v : v;
}

/**
 * Evaluate the complete 41-badge TopNews-parity catalog against normalized user metrics.
 * Badge IDs, emojis, names, categories, rarities, and thresholds match `TopNews-API/src/Users/user-badges.ts`
 * 1:1 so cross-site badge deduplication between Comment Protocol and TopNews is exact.
 */
export function evaluateUserBadges(m: UserBadgeMetrics): UserBadgeItem[] {
  return [
    // ── 1. Identity & Verification (9 badges) ───────────────────────────────
    {
      id: "x_connected",
      emoji: "🐦",
      name: "X Connected",
      description: "Linked your X (Twitter) account to your profile",
      howToEarn: "Connect your X (Twitter) account in your profile settings.",
      category: "identity",
      rarity: "common",
      unlocked: m.twitterConnected,
      action: m.twitterConnected ? undefined : { label: "Connect X", type: "x" },
    },
    {
      id: "wallet_connected",
      emoji: "👛",
      name: "Wallet Connected",
      description: "Connected a Solana or Ethereum wallet to your account",
      howToEarn: "Link a Solana or Ethereum wallet to your account.",
      category: "identity",
      rarity: "common",
      unlocked: m.walletConnected,
      action: m.walletConnected
        ? undefined
        : { label: "Link Wallet", type: "wallet" },
    },
    {
      id: "verified_human",
      emoji: "🖐️",
      name: "Humanity Verified",
      description:
        "Completed Humanity Protocol hand scan verification (satisfies the 100-comment Proof of Humanity requirement for Prize Pool payouts)",
      howToEarn:
        "Complete a Humanity Protocol hand scan verification (desktop or mobile QR).",
      category: "identity",
      rarity: "rare",
      unlocked: m.humanityVerified,
      action: m.humanityVerified
        ? undefined
        : { label: "Verify Hand Scan", type: "humanity" },
    },
    {
      id: "gitcoin_passport",
      emoji: "🪪",
      name: "Gitcoin Passport",
      description:
        "Verified unique human score (20+) via Gitcoin / Human Passport (satisfies the 100-comment Proof of Humanity requirement for Prize Pool payouts)",
      howToEarn:
        "Link an Ethereum wallet with a Gitcoin / Human Passport score of 20+ and verify.",
      category: "identity",
      rarity: "rare",
      unlocked: m.gitcoinVerified,
      action: m.gitcoinVerified
        ? undefined
        : { label: "Verify Gitcoin", type: "gitcoin" },
    },
    {
      id: "usdc_human",
      emoji: "🛡️",
      name: "Wallet Funded",
      description: "Funded your USDC wallet with at least $1.00 USDC",
      howToEarn: "Deposit at least $1.00 USDC into your Reputation or Tip Jar wallet.",
      category: "identity",
      rarity: "common",
      unlocked: m.usdcWalletFunded,
      action: m.usdcWalletFunded
        ? undefined
        : { label: "Fund USDC", type: "fund" },
    },
    {
      id: "multichain",
      emoji: "⛓️",
      name: "Multi-Chain",
      description: "Connected both a Solana wallet and an Ethereum wallet",
      howToEarn: "Connect both a Solana wallet and an Ethereum wallet to your profile.",
      category: "identity",
      rarity: "uncommon",
      unlocked: m.hasSolanaWallet && m.hasEthereumWallet,
      progress: {
        current: (m.hasSolanaWallet ? 1 : 0) + (m.hasEthereumWallet ? 1 : 0),
        target: 2,
        unit: "chains",
      },
      action:
        m.hasSolanaWallet && m.hasEthereumWallet
          ? undefined
          : { label: "Link Wallet", type: "wallet" },
    },
    {
      id: "onchain_passport",
      emoji: "🛂",
      name: "On-Chain Passport",
      description: "Activated your on-chain profile on Solana",
      howToEarn: "Activate your Comment Protocol on-chain profile PDA on Solana.",
      category: "identity",
      rarity: "rare",
      unlocked: m.onChainPassport,
      action: m.onChainPassport
        ? undefined
        : { label: "Link Wallet", type: "wallet" },
    },
    {
      id: "og69_holder",
      emoji: "👑",
      name: "OG69 Holder",
      description:
        "Verified Original Sixty Nine NFT holder with Rich Man’s News access",
      howToEarn: "Hold and verify an Original Sixty Nine NFT in a connected wallet.",
      category: "identity",
      rarity: "legendary",
      unlocked: m.og69Verified,
      action: m.og69Verified
        ? undefined
        : { label: "Link Wallet", type: "wallet" },
    },
    {
      id: "bio_crafted",
      emoji: "📝",
      name: "Bio Crafted",
      description: "Completed your profile bio and verified email",
      howToEarn: "Fill out your profile bio and save a verified email address.",
      category: "identity",
      rarity: "common",
      unlocked: m.hasBioAndEmail,
      action: m.hasBioAndEmail ? undefined : { label: "Edit Bio", type: "bio" },
    },

    // ── 2. Comment Milestones (8 badges) ────────────────────────────────────
    {
      id: "comments_1",
      emoji: "💬",
      name: "First Words",
      description: "Posted your very first comment on Comment Protocol",
      howToEarn: "Post 1 comment on any web thread or embedded widget.",
      category: "comments",
      rarity: "common",
      unlocked: m.totalComments >= 1,
      progress: {
        current: clampNonNegative(m.totalComments),
        target: 1,
        unit: "comments",
      },
    },
    {
      id: "comments_10",
      emoji: "🗣️",
      name: "Regular Voice",
      description: "Posted 10+ comments across threads",
      howToEarn: "Post 10 total comments across Comment Protocol or partner sites.",
      category: "comments",
      rarity: "common",
      unlocked: m.totalComments >= 10,
      progress: {
        current: clampNonNegative(m.totalComments),
        target: 10,
        unit: "comments",
      },
    },
    {
      id: "comments_50",
      emoji: "🎙️",
      name: "Thread Regular",
      description: "Posted 50+ comments across threads",
      howToEarn: "Post 50 total comments across Comment Protocol or partner sites.",
      category: "comments",
      rarity: "uncommon",
      unlocked: m.totalComments >= 50,
      progress: {
        current: clampNonNegative(m.totalComments),
        target: 50,
        unit: "comments",
      },
    },
    {
      id: "comments_100",
      emoji: "💯",
      name: "100 Comments",
      description: "Reached 100+ comments across the network",
      howToEarn: "Post 100 total comments.",
      category: "comments",
      rarity: "rare",
      unlocked: m.totalComments >= 100,
      progress: {
        current: clampNonNegative(m.totalComments),
        target: 100,
        unit: "comments",
      },
    },
    {
      id: "comments_250",
      emoji: "📣",
      name: "Town Crier",
      description: "Reached 250+ comments across the network",
      howToEarn: "Post 250 total comments.",
      category: "comments",
      rarity: "rare",
      unlocked: m.totalComments >= 250,
      progress: {
        current: clampNonNegative(m.totalComments),
        target: 250,
        unit: "comments",
      },
    },
    {
      id: "comments_500",
      emoji: "🏛️",
      name: "Forum Pillar",
      description: "Reached 500+ comments across the network",
      howToEarn: "Post 500 total comments.",
      category: "comments",
      rarity: "epic",
      unlocked: m.totalComments >= 500,
      progress: {
        current: clampNonNegative(m.totalComments),
        target: 500,
        unit: "comments",
      },
    },
    {
      id: "comments_1000",
      emoji: "🏆",
      name: "1,000 Comments",
      description: "Joined the elite 1,000+ comments club",
      howToEarn: "Post 1,000 total comments.",
      category: "comments",
      rarity: "epic",
      unlocked: m.totalComments >= 1000,
      progress: {
        current: clampNonNegative(m.totalComments),
        target: 1000,
        unit: "comments",
      },
    },
    {
      id: "comments_5000",
      emoji: "🐉",
      name: "Comment Legend",
      description: "Posted 5,000+ comments — mythic network veteran",
      howToEarn: "Post 5,000 total comments.",
      category: "comments",
      rarity: "legendary",
      unlocked: m.totalComments >= 5000,
      progress: {
        current: clampNonNegative(m.totalComments),
        target: 5000,
        unit: "comments",
      },
    },

    // ── 3. Karma & Reputation (8 badges) ────────────────────────────────────
    {
      id: "karma_10",
      emoji: "✨",
      name: "Rising Signal",
      description: "Earned 10+ karma points from the community",
      howToEarn: "Receive upvotes to reach 10+ karma.",
      category: "reputation",
      rarity: "common",
      unlocked: m.karma >= 10,
      progress: { current: clampNonNegative(m.karma), target: 10, unit: "karma" },
    },
    {
      id: "karma_100",
      emoji: "⚡",
      name: "100 Karma",
      description: "Earned 100+ karma points from upvotes",
      howToEarn: "Receive upvotes to reach 100+ karma.",
      category: "reputation",
      rarity: "uncommon",
      unlocked: m.karma >= 100,
      progress: { current: clampNonNegative(m.karma), target: 100, unit: "karma" },
    },
    {
      id: "karma_500",
      emoji: "🌟",
      name: "500 Karma",
      description: "Earned 500+ karma points across the network",
      howToEarn: "Receive upvotes to reach 500+ karma.",
      category: "reputation",
      rarity: "rare",
      unlocked: m.karma >= 500,
      progress: { current: clampNonNegative(m.karma), target: 500, unit: "karma" },
    },
    {
      id: "karma_1000",
      emoji: "☄️",
      name: "1K Karma Icon",
      description: "Earned 1,000+ karma points from top-voted posts & comments",
      howToEarn: "Receive upvotes to reach 1,000+ karma.",
      category: "reputation",
      rarity: "epic",
      unlocked: m.karma >= 1000,
      progress: { current: clampNonNegative(m.karma), target: 1000, unit: "karma" },
    },
    {
      id: "rep_10",
      emoji: "💵",
      name: "$10 Reputation",
      description: "Built $10+ USDC in your Reputation Wallet",
      howToEarn: "Build $10+ USDC in your Reputation Wallet.",
      category: "reputation",
      rarity: "common",
      unlocked: m.reputationUsdc >= 10,
      progress: { current: round2(m.reputationUsdc), target: 10, unit: "USDC" },
      action:
        m.reputationUsdc >= 10 ? undefined : { label: "Fund USDC", type: "fund" },
    },
    {
      id: "rep_100",
      emoji: "💰",
      name: "$100 Reputation",
      description: "Built $100+ USDC in your Reputation Wallet",
      howToEarn: "Build $100+ USDC in your Reputation Wallet.",
      category: "reputation",
      rarity: "rare",
      unlocked: m.reputationUsdc >= 100,
      progress: { current: round2(m.reputationUsdc), target: 100, unit: "USDC" },
      action:
        m.reputationUsdc >= 100 ? undefined : { label: "Fund USDC", type: "fund" },
    },
    {
      id: "rep_1000",
      emoji: "💎",
      name: "$1,000 Reputation",
      description: "Reached $1,000+ USDC in your Reputation Wallet",
      howToEarn: "Build $1,000+ USDC in your Reputation Wallet.",
      category: "reputation",
      rarity: "epic",
      unlocked: m.reputationUsdc >= 1000,
      progress: { current: round2(m.reputationUsdc), target: 1000, unit: "USDC" },
      action:
        m.reputationUsdc >= 1000 ? undefined : { label: "Fund USDC", type: "fund" },
    },
    {
      id: "rep_5000",
      emoji: "🐋",
      name: "$5,000 Whale Rep",
      description: "Reached $5,000+ USDC in your Reputation Wallet",
      howToEarn: "Build $5,000+ USDC in your Reputation Wallet.",
      category: "reputation",
      rarity: "legendary",
      unlocked: m.reputationUsdc >= 5000,
      progress: { current: round2(m.reputationUsdc), target: 5000, unit: "USDC" },
      action:
        m.reputationUsdc >= 5000 ? undefined : { label: "Fund USDC", type: "fund" },
    },

    // ── 4. Tips, Bounties & Prize Pools (8 badges) ──────────────────────────
    {
      id: "tip_sent_1",
      emoji: "🪙",
      name: "First Tip Sent",
      description: "Tipped a fellow commenter in USDC using the 💰 button",
      howToEarn: "Send your first tip to another commenter.",
      category: "economy",
      rarity: "common",
      unlocked: m.tipsSentCount >= 1,
      progress: {
        current: clampNonNegative(m.tipsSentCount),
        target: 1,
        unit: "tips",
      },
    },
    {
      id: "tip_sent_25",
      emoji: "🎩",
      name: "Generous Tipper",
      description: "Sent $25+ USDC in total tips to commenters",
      howToEarn: "Send at least $25 USDC in cumulative tips to commenters.",
      category: "economy",
      rarity: "rare",
      unlocked: m.tipsSentUsdc >= 25,
      progress: { current: round2(m.tipsSentUsdc), target: 25, unit: "USDC" },
    },
    {
      id: "tip_received_1",
      emoji: "🧲",
      name: "Tip Magnet",
      description: "Received your first USDC tip for a great comment",
      howToEarn: "Receive a tip from another reader on one of your comments.",
      category: "economy",
      rarity: "uncommon",
      unlocked: m.tipsReceivedCount >= 1,
      progress: {
        current: clampNonNegative(m.tipsReceivedCount),
        target: 1,
        unit: "tips",
      },
    },
    {
      id: "tip_received_10",
      emoji: "💸",
      name: "Crowd Favorite",
      description: "Received 10+ USDC tips from other readers",
      howToEarn: "Receive 10 or more tips from other readers.",
      category: "economy",
      rarity: "epic",
      unlocked: m.tipsReceivedCount >= 10,
      progress: {
        current: clampNonNegative(m.tipsReceivedCount),
        target: 10,
        unit: "tips",
      },
    },
    {
      id: "bounty_winner",
      emoji: "🎯",
      name: "Bounty Hunter",
      description: "Won a USDC post bounty for delivering the best answer",
      howToEarn: "Win a USDC post bounty for the best answer.",
      category: "economy",
      rarity: "rare",
      unlocked: m.bountiesWonCount >= 1,
      progress: {
        current: clampNonNegative(m.bountiesWonCount),
        target: 1,
        unit: "bounties",
      },
    },
    {
      id: "bounty_sponsor",
      emoji: "📜",
      name: "Bounty Patron",
      description: "Posted a story with a live USDC bounty attached",
      howToEarn: "Sponsor a bounty or verified domain sponsor campaign.",
      category: "economy",
      rarity: "uncommon",
      unlocked: m.bountiesSponsoredCount >= 1,
      progress: {
        current: clampNonNegative(m.bountiesSponsoredCount),
        target: 1,
        unit: "bounties",
      },
    },
    {
      id: "pool_earner",
      emoji: "🏅",
      name: "Pool Earner",
      description: "Earned a daily USDC payout from a board or domain Prize Pool",
      howToEarn: "Rank in the Top 30 of a daily Prize Pool distribution.",
      category: "economy",
      rarity: "uncommon",
      unlocked: m.poolEarningsCount >= 1,
      progress: {
        current: clampNonNegative(m.poolEarningsCount),
        target: 1,
        unit: "payouts",
      },
    },
    {
      id: "pool_donor",
      emoji: "⛲",
      name: "Pool Benefactor",
      description: "Donated USDC to fund a community Prize Pool on-chain",
      howToEarn: "Fund any domain or community Prize Pool with USDC.",
      category: "economy",
      rarity: "epic",
      unlocked: m.poolDonationsCount >= 1,
      progress: {
        current: clampNonNegative(m.poolDonationsCount),
        target: 1,
        unit: "donations",
      },
    },

    // ── 5. Submissions, Streaks & Community (8 badges) ──────────────────────
    {
      id: "submissions_1",
      emoji: "📰",
      name: "First Scoop",
      description: "Submitted your first post, meme, or discussion",
      howToEarn: "Submit your first meme or verified domain discussion.",
      category: "community",
      rarity: "common",
      unlocked: m.submissionsCount >= 1,
      progress: {
        current: clampNonNegative(m.submissionsCount),
        target: 1,
        unit: "posts",
      },
    },
    {
      id: "submissions_10",
      emoji: "🗞️",
      name: "News Hound",
      description: "Submitted 10+ posts or stories to community boards",
      howToEarn: "Submit 10+ posts or memes across the community.",
      category: "community",
      rarity: "uncommon",
      unlocked: m.submissionsCount >= 10,
      progress: {
        current: clampNonNegative(m.submissionsCount),
        target: 10,
        unit: "posts",
      },
    },
    {
      id: "submissions_50",
      emoji: "📡",
      name: "Front Page Editor",
      description: "Submitted 50+ posts or stories across the network",
      howToEarn: "Submit 50+ posts or memes across the community.",
      category: "community",
      rarity: "rare",
      unlocked: m.submissionsCount >= 50,
      progress: {
        current: clampNonNegative(m.submissionsCount),
        target: 50,
        unit: "posts",
      },
    },
    {
      id: "viral_story",
      emoji: "🚀",
      name: "Viral Hit",
      description: "Submitted a post that reached 25+ upvotes",
      howToEarn: "Have one of your submitted posts reach 25+ upvotes.",
      category: "community",
      rarity: "rare",
      unlocked: m.maxStoryPoints >= 25,
      progress: {
        current: clampNonNegative(m.maxStoryPoints),
        target: 25,
        unit: "points",
      },
    },
    {
      id: "hub_explorer",
      emoji: "🧭",
      name: "Hub Explorer",
      description: "Contributed across 3+ different hubs or topic surfaces",
      howToEarn: "Comment or post across at least 3 different categories or hubs.",
      category: "community",
      rarity: "uncommon",
      unlocked: m.distinctHubsCount >= 3,
      progress: {
        current: clampNonNegative(m.distinctHubsCount),
        target: 3,
        unit: "hubs",
      },
    },
    {
      id: "votes_25",
      emoji: "👍",
      name: "Active Curator",
      description: "Cast 25+ upvotes to surface great content",
      howToEarn: "Cast at least 25 upvotes on comments or posts.",
      category: "community",
      rarity: "common",
      unlocked: m.votesCastCount >= 25,
      progress: {
        current: clampNonNegative(m.votesCastCount),
        target: 25,
        unit: "votes",
      },
    },
    {
      id: "streak_7",
      emoji: "🔥",
      name: "7-Day Streak",
      description: "Maintained a 7-day consecutive posting or commenting streak",
      howToEarn: "Post or comment for 7 consecutive days.",
      category: "community",
      rarity: "rare",
      unlocked: m.bestStreakDays >= 7,
      progress: {
        current: clampNonNegative(m.bestStreakDays),
        target: 7,
        unit: "days",
      },
    },
    {
      id: "streak_30",
      emoji: "🌋",
      name: "30-Day Unstoppable",
      description: "Maintained a 30-day consecutive commenting streak",
      howToEarn: "Post or comment for 30 consecutive days.",
      category: "community",
      rarity: "legendary",
      unlocked: m.bestStreakDays >= 30,
      progress: {
        current: clampNonNegative(m.bestStreakDays),
        target: 30,
        unit: "days",
      },
    },
  ];
}

export function toEarnedEmojiBadges(badges: UserBadgeItem[]): EarnedEmojiBadge[] {
  return badges
    .filter((b) => b.unlocked)
    .map((b) => ({
      id: b.id,
      emoji: b.emoji,
      name: b.name,
      description: b.description,
      category: b.category,
      rarity: b.rarity,
    }));
}

// ── Bounded In-Memory + Redis TTL Caches ────────────────────────────────────

const USER_BADGES_CACHE_TTL_MS = 30_000;
const USER_BADGES_CACHE_TTL_SEC = 30;
const USER_BADGES_L1_HYDRATION_TTL_MS = Math.min(
  60_000,
  Math.floor(USER_BADGES_CACHE_TTL_MS / 4),
);
const USER_BADGES_CACHE_MAX = 500;
const AUTHOR_SUMMARY_CACHE_TTL_MS = 60_000;
const AUTHOR_SUMMARY_CACHE_TTL_SEC = 60;
const AUTHOR_SUMMARY_L1_HYDRATION_TTL_MS = Math.min(
  60_000,
  Math.floor(AUTHOR_SUMMARY_CACHE_TTL_MS / 4),
);
const AUTHOR_SUMMARY_CACHE_MAX = 2_000;
const REDIS_BATCH_CHUNK_SIZE = 100;

type CacheBox<T> = { value: T; expiresAt: number };

const userBadgesCache = new Map<string, CacheBox<UserBadgesResponse>>();
const authorSummaryCache = new Map<string, CacheBox<CommenterBadgeSummary>>();

function singleBadgeCacheKey(userId: string, includePrivy: boolean): string {
  return `badges:v2:single:${userId}:${includePrivy ? 1 : 0}`;
}

function batchBadgeCacheKey(userId: string, includePrivy: boolean): string {
  return `badges:v2:batch:${userId}:${includePrivy ? 1 : 0}`;
}

function cacheGet<T>(map: Map<string, CacheBox<T>>, key: string): T | null {
  const entry = map.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    map.delete(key);
    return null;
  }
  return entry.value;
}

function cacheSet<T>(
  map: Map<string, CacheBox<T>>,
  key: string,
  value: T,
  ttlMs: number,
  maxEntries: number,
): void {
  const now = Date.now();
  if (map.size >= maxEntries) {
    for (const [k, v] of map) {
      if (v.expiresAt <= now) map.delete(k);
    }
    while (map.size >= maxEntries) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }
  map.delete(key);
  map.set(key, { value, expiresAt: now + ttlMs });
}

async function redisGetJson<T>(key: string): Promise<T | null> {
  const redis = getRedis();
  if (!redis) return null;
  try {
    const raw = await redis.get(key);
    if (!raw) return null;
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

async function redisSetJson(key: string, value: unknown, ttlSec: number): Promise<void> {
  const redis = getRedis();
  if (!redis) return;
  try {
    await redis.set(key, JSON.stringify(value), "EX", ttlSec);
  } catch {
    /* optional cache */
  }
}

export async function invalidateUserBadgeCacheAsync(userId: string): Promise<void> {
  if (!userId) return;
  const singleTrue = singleBadgeCacheKey(userId, true);
  const singleFalse = singleBadgeCacheKey(userId, false);
  const batchTrue = batchBadgeCacheKey(userId, true);
  const batchFalse = batchBadgeCacheKey(userId, false);
  userBadgesCache.delete(singleTrue);
  userBadgesCache.delete(singleFalse);
  authorSummaryCache.delete(batchTrue);
  authorSummaryCache.delete(batchFalse);
  const redis = getRedis();
  if (redis) {
    try {
      await redis.del(singleTrue, singleFalse, batchTrue, batchFalse);
    } catch {
      /* optional cache */
    }
  }
}

export function invalidateUserBadgeCache(userId: string): void {
  if (!userId) return;
  void invalidateUserBadgeCacheAsync(userId);
}

export function clearBadgeCaches(): void {
  userBadgesCache.clear();
  authorSummaryCache.clear();
}

function emptyBadgesResponse(): UserBadgesResponse {
  const emptyMetrics: UserBadgeMetrics = {
    twitterConnected: false,
    walletConnected: false,
    hasSolanaWallet: false,
    hasEthereumWallet: false,
    humanityVerified: false,
    gitcoinVerified: false,
    usdcWalletFunded: false,
    onChainPassport: false,
    og69Verified: false,
    hasBioAndEmail: false,
    totalComments: 0,
    karma: 0,
    reputationUsdc: 0,
    tipsSentCount: 0,
    tipsSentUsdc: 0,
    tipsReceivedCount: 0,
    bountiesWonCount: 0,
    bountiesSponsoredCount: 0,
    poolEarningsCount: 0,
    poolDonationsCount: 0,
    submissionsCount: 0,
    maxStoryPoints: 0,
    distinctHubsCount: 0,
    votesCastCount: 0,
    bestStreakDays: 0,
  };
  const badges = evaluateUserBadges(emptyMetrics);
  return {
    username: null,
    badges,
    unlockedCount: 0,
    totalCount: badges.length,
    streakDays: 0,
    longestStreakDays: 0,
    totalComments: 0,
    karma: 0,
    reputationUsdc: 0,
    twitterConnected: false,
    twitterUsername: null,
    walletConnected: false,
    humanityVerified: false,
    humanityVerifiedAt: null,
    humanityConfigured: isHumanityConfigured(),
    gitcoinVerified: false,
    gitcoinScore: null,
    gitcoinVerifiedAt: null,
    gitcoinConfigured: isGitcoinPassportConfigured(),
    og69Verified: false,
  };
}

function isRealPrivyDid(did: string | null | undefined): did is string {
  const clean = (did ?? "").trim();
  return Boolean(clean) && !clean.startsWith(FORCE_INCLUDE_PLACEHOLDER_PREFIX);
}

/**
 * Compute the full TopNews-parity badge catalog and stats for a single user.
 */
export async function computeUserBadges(
  userId: string,
  opts?: { includePrivy?: boolean; bypassCache?: boolean },
): Promise<UserBadgesResponse> {
  const includePrivy = opts?.includePrivy !== false;
  const bypassCache = opts?.bypassCache === true;
  const cacheKey = singleBadgeCacheKey(userId, includePrivy);

  if (!bypassCache) {
    const cached = cacheGet(userBadgesCache, cacheKey);
    if (cached) return cached;
    const redisCached = await redisGetJson<UserBadgesResponse>(cacheKey);
    if (redisCached) {
      cacheSet(
        userBadgesCache,
        cacheKey,
        redisCached,
        USER_BADGES_L1_HYDRATION_TTL_MS,
        USER_BADGES_CACHE_MAX,
      );
      return redisCached;
    }
  }

  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      privyDid: true,
      username: true,
      about: true,
      email: true,
      karma: true,
      walletAddress: true,
      ethWalletAddress: true,
      reputationMicroUsdc: true,
      tipJarMicroUsdc: true,
      onChainProfilePda: true,
      worldIdNullifier: true,
      humanityVerified: true,
      humanityVerifiedAt: true,
      humanityExpiresAt: true,
      gitcoinVerified: true,
      gitcoinScore: true,
      gitcoinVerifiedAt: true,
      gitcoinExpiresAt: true,
      og69Verified: true,
    },
  });

  if (!user) return emptyBadgesResponse();

  const ethClean = user.ethWalletAddress?.trim();
  const userWallets = Array.from(
    new Set(
      [user.walletAddress?.trim(), ethClean, ethClean?.toLowerCase()].filter(
        (w): w is string => Boolean(w),
      ),
    ),
  );

  const [
    webCommentCount,
    protocolCommentCount,
    commentVoteCount,
    memeVoteCount,
    protocolVoteCount,
    ledgerGroups,
    protoTipsSent,
    protoTipsReceivedCount,
    poolEarningsCount,
    poolDonationsCount,
    recentPoolDates,
    memes,
    verifiedSponsorCount,
    distinctProtoCategories,
    distinctWebSurfaces,
    streaksMap,
    privyOutcome,
  ] = await Promise.all([
    prisma.comment.count({ where: { userId: user.id } }),
    prisma.protocolComment.count({
      where:
        userWallets.length > 0
          ? {
              hidden: false,
              OR: [
                { userId: user.id },
                { userId: null, authorWallet: { in: userWallets } },
              ],
            }
          : { hidden: false, userId: user.id },
    }),
    prisma.commentVote.count({ where: { userId: user.id } }),
    prisma.memeVote.count({ where: { userId: user.id } }),
    prisma.protocolCommentVote.count({
      where: { userId: user.id, value: { gt: 0 } },
    }),
    prisma.userWalletLedger.groupBy({
      by: ["kind"],
      where: { userId: user.id },
      _count: { _all: true },
      _sum: { amountMicroUsdc: true },
    }),
    prisma.protocolCommentTip.aggregate({
      where:
        userWallets.length > 0
          ? {
              OR: [
                { fromUserId: user.id },
                { fromUserId: null, fromWallet: { in: userWallets } },
              ],
            }
          : { fromUserId: user.id },
      _count: { _all: true },
      _sum: { amountMicroUsdc: true },
    }),
    userWallets.length > 0
      ? prisma.protocolCommentTip.count({
          where: { toWallet: { in: userWallets } },
        })
      : Promise.resolve(0),
    prisma.prizePoolEarning.count({ where: { userId: user.id } }),
    prisma.prizePoolDonation.count({ where: { userId: user.id } }),
    prisma.prizePoolEarning.findMany({
      where: { userId: user.id },
      select: { createdAt: true },
      orderBy: { createdAt: "desc" },
      take: 365,
    }),
    prisma.meme.findMany({
      where: { userId: user.id },
      select: { score: true },
    }),
    prisma.domainSponsor.count({
      where: { ownerUserId: user.id, verified: true },
    }),
    prisma.protocolComment.findMany({
      where: {
        hidden: false,
        categoryTag: { not: null },
        OR:
          userWallets.length > 0
            ? [
                { userId: user.id },
                { userId: null, authorWallet: { in: userWallets } },
              ]
            : [{ userId: user.id }],
      },
      distinct: ["categoryTag"],
      select: { categoryTag: true },
    }),
    prisma.comment.findMany({
      where: { userId: user.id },
      select: {
        domainId: true,
        memeId: true,
        mapPlaceId: true,
        podcastId: true,
        starObjectId: true,
        kalshiMarketId: true,
        chainTransactionId: true,
      },
      take: 100,
    }),
    computeUserStreaksBatch(
      [
        {
          id: user.id,
          walletAddress: user.walletAddress,
          ethWalletAddress: user.ethWalletAddress,
        },
      ],
      { lookbackDays: 365, bypassCache },
    ),
    includePrivy && isRealPrivyDid(user.privyDid)
      ? fetchPrivyUserAccountsStrict(user.privyDid, bypassCache).catch(() => null)
      : Promise.resolve(null),
  ]);

  const privySummary: PrivyUserAccountsSummary | null =
    privyOutcome?.ok ? privyOutcome.summary : null;

  let ledgerTipsSentCount = 0;
  let ledgerTipsSentMicroUsdc = BigInt(0);
  let ledgerTipsReceivedCount = 0;
  let bountiesWonCount = 0;
  let bountiesSponsoredCount = verifiedSponsorCount;
  let fundedMicroUsdc = BigInt(0);

  for (const g of ledgerGroups) {
    const cnt = g._count._all;
    const sum = g._sum.amountMicroUsdc ?? BigInt(0);
    if (g.kind === "tip_sent") {
      ledgerTipsSentCount += cnt;
      ledgerTipsSentMicroUsdc += absBigInt(sum);
    } else if (g.kind === "tip_received") {
      ledgerTipsReceivedCount += cnt;
    } else if (g.kind === "bounty_received") {
      bountiesWonCount += cnt;
    } else if (g.kind === "bounty_sponsored") {
      bountiesSponsoredCount += cnt;
    } else if (
      g.kind === "fund_usdc_sol" ||
      g.kind === "fund_usdc_eth" ||
      g.kind === "fund_card"
    ) {
      if (sum > BigInt(0)) fundedMicroUsdc += sum;
    }
  }

  const tipsSentCount = ledgerTipsSentCount + (protoTipsSent._count._all ?? 0);
  const tipsSentUsdc = microUsdcToUsdc(
    ledgerTipsSentMicroUsdc + (protoTipsSent._sum.amountMicroUsdc ?? BigInt(0)),
  );
  const tipsReceivedCount = ledgerTipsReceivedCount + protoTipsReceivedCount;

  const totalComments = webCommentCount + protocolCommentCount;

  let maxStoryPoints = 0;
  for (const m of memes) {
    if ((m.score ?? 0) > maxStoryPoints) maxStoryPoints = m.score ?? 0;
  }

  const distinctHubs = new Set<string>();
  for (const row of distinctProtoCategories) {
    const tag = row.categoryTag?.trim().toLowerCase();
    if (tag) distinctHubs.add(`cat:${tag}`);
  }
  for (const c of distinctWebSurfaces) {
    if (c.domainId) distinctHubs.add(`domain:${c.domainId}`);
    if (c.memeId) distinctHubs.add("surface:memes");
    if (c.mapPlaceId) distinctHubs.add("surface:locations");
    if (c.podcastId) distinctHubs.add("surface:podcasts");
    if (c.starObjectId) distinctHubs.add("surface:stars");
    if (c.kalshiMarketId) distinctHubs.add("surface:markets");
    if (c.chainTransactionId) distinctHubs.add("surface:txs");
  }

  const baseStreak = streaksMap.get(user.id) ?? {
    currentStreak: 0,
    longestStreak: 0,
    activeToday: false,
    activeDaysTotal: 0,
  };
  const poolStreak =
    recentPoolDates.length > 0
      ? computeStreakSummaryFromTimestamps(recentPoolDates.map((r) => r.createdAt))
      : null;
  const currentStreak = Math.max(
    baseStreak.currentStreak,
    poolStreak?.currentStreak ?? 0,
  );
  const longestStreak = Math.max(
    baseStreak.longestStreak,
    poolStreak?.longestStreak ?? 0,
    currentStreak,
  );

  const currentBalancesMicroUsdc =
    (user.reputationMicroUsdc ?? BigInt(0)) + (user.tipJarMicroUsdc ?? BigInt(0));
  const maxFunded =
    currentBalancesMicroUsdc > fundedMicroUsdc
      ? currentBalancesMicroUsdc
      : fundedMicroUsdc;
  const usdcWalletFunded = maxFunded >= MIN_FUNDED_MICRO_USDC;

  const hasSolanaWallet = Boolean(
    user.walletAddress?.trim() || (privySummary && privySummary.solanaWallets.length > 0),
  );
  const hasEthereumWallet = Boolean(
    user.ethWalletAddress?.trim() || (privySummary && privySummary.evmWallets.length > 0),
  );
  const walletConnected = hasSolanaWallet || hasEthereumWallet;
  const twitterConnected = Boolean(privySummary?.twitterConnected);
  const twitterUsername = privySummary?.twitterUsername ?? null;

  const humanityVerified =
    hasActiveHumanityVerification(user) || Boolean(user.worldIdNullifier?.trim());
  const humanityVerifiedAt = user.humanityVerifiedAt
    ? user.humanityVerifiedAt.toISOString()
    : null;
  const gitcoinVerified = hasActiveGitcoinVerification(user);
  const gitcoinVerifiedAt = user.gitcoinVerifiedAt
    ? user.gitcoinVerifiedAt.toISOString()
    : null;
  const gitcoinScore =
    typeof user.gitcoinScore === "number" ? user.gitcoinScore : null;
  const og69Verified = Boolean(user.og69Verified);
  // M-14: Apply active OG69 $100k reputation boost consistently with TopNews & Reputation Snapshots.
  const effectiveReputationMicro =
    (user.reputationMicroUsdc ?? BigInt(0)) +
    (og69Verified ? OG69_REPUTATION_BOOST_MICRO_USDC : BigInt(0));
  const reputationUsdc = microUsdcToUsdc(effectiveReputationMicro);
  const karma = user.karma ?? 0;

  const metrics: UserBadgeMetrics = {
    twitterConnected,
    walletConnected,
    hasSolanaWallet,
    hasEthereumWallet,
    humanityVerified,
    gitcoinVerified,
    usdcWalletFunded,
    onChainPassport: Boolean(user.onChainProfilePda),
    og69Verified,
    hasBioAndEmail: Boolean(user.about?.trim() && user.email?.trim()),
    totalComments,
    karma,
    reputationUsdc,
    tipsSentCount,
    tipsSentUsdc,
    tipsReceivedCount,
    bountiesWonCount,
    bountiesSponsoredCount,
    poolEarningsCount,
    poolDonationsCount,
    submissionsCount: memes.length + verifiedSponsorCount,
    maxStoryPoints,
    distinctHubsCount: distinctHubs.size,
    votesCastCount: commentVoteCount + memeVoteCount + protocolVoteCount,
    bestStreakDays: longestStreak,
  };

  const badges = evaluateUserBadges(metrics);
  const unlockedCount = badges.reduce((sum, b) => sum + (b.unlocked ? 1 : 0), 0);

  const response: UserBadgesResponse = {
    username: user.username ?? null,
    badges,
    unlockedCount,
    totalCount: badges.length,
    streakDays: currentStreak,
    longestStreakDays: longestStreak,
    totalComments,
    karma,
    reputationUsdc,
    twitterConnected,
    twitterUsername,
    walletConnected,
    humanityVerified,
    humanityVerifiedAt,
    humanityConfigured: isHumanityConfigured(),
    gitcoinVerified,
    gitcoinScore,
    gitcoinVerifiedAt,
    gitcoinConfigured: isGitcoinPassportConfigured(),
    og69Verified,
  };

  const isDegradedPrivy =
    includePrivy &&
    isRealPrivyDid(user.privyDid) &&
    privyOutcome !== null &&
    privyOutcome.configured &&
    !privyOutcome.ok;

  if (!isDegradedPrivy) {
    cacheSet(
      userBadgesCache,
      cacheKey,
      response,
      USER_BADGES_CACHE_TTL_MS,
      USER_BADGES_CACHE_MAX,
    );
    await redisSetJson(cacheKey, response, USER_BADGES_CACHE_TTL_SEC);
  }

  return response;
}

export interface AuthorBadgeLookupInput {
  userId?: string | null;
  walletAddress?: string | null;
  username?: string | null;
}

/**
 * Batched computation of commenter badge summaries (`CommenterBadgeSummary`) for
 * threads and feeds using grouped Prisma queries + a 60s in-memory TTL cache
 * (zero N+1 queries).
 *
 * Returned map is keyed by `userId`, lowercase `walletAddress` (and original Solana
 * wallet casing), and lowercase `username`.
 */
export async function computeAuthorBadgeSummariesBatch(
  inputs: AuthorBadgeLookupInput[],
  opts?: { includePrivy?: boolean; bypassCache?: boolean },
): Promise<Map<string, CommenterBadgeSummary>> {
  const result = new Map<string, CommenterBadgeSummary>();
  if (inputs.length === 0) return result;

  // C-V4-13: Default `includePrivy` to `false` on batch thread/feed lookups so
  // public GET routes never trigger live Privy API storms.
  const includePrivy = opts?.includePrivy === true;
  const bypassCache = opts?.bypassCache === true;

  const userIdsSet = new Set<string>();
  const walletsSet = new Set<string>();
  const usernamesSet = new Set<string>();

  for (const inp of inputs) {
    const uid = inp.userId?.trim();
    if (uid) userIdsSet.add(uid);
    const w = inp.walletAddress?.trim();
    if (w) {
      walletsSet.add(w);
      if (w.startsWith("0x") || w.startsWith("0X")) {
        walletsSet.add(w.toLowerCase());
      }
    }
    const uname = inp.username?.trim();
    if (uname) usernamesSet.add(uname.toLowerCase());
  }

  const orConditions: Array<Record<string, unknown>> = [];
  if (userIdsSet.size > 0) {
    orConditions.push({ id: { in: Array.from(userIdsSet) } });
  }
  if (walletsSet.size > 0) {
    const walletList = Array.from(walletsSet);
    const ethWalletList = Array.from(
      new Set(
        walletList
          .filter((w) => w.startsWith("0x") || w.startsWith("0X"))
          .flatMap((w) => [w.toLowerCase(), w]),
      ),
    );
    orConditions.push({ walletAddress: { in: walletList } });
    if (ethWalletList.length > 0) {
      orConditions.push({ ethWalletAddress: { in: ethWalletList } });
    } else {
      orConditions.push({ ethWalletAddress: { in: walletList } });
    }
  }
  if (usernamesSet.size > 0) {
    orConditions.push({ username: { in: Array.from(usernamesSet) } });
  }

  if (orConditions.length === 0) return result;

  const users = await prisma.user.findMany({
    where: { OR: orConditions },
    select: {
      id: true,
      privyDid: true,
      username: true,
      about: true,
      email: true,
      karma: true,
      walletAddress: true,
      ethWalletAddress: true,
      reputationMicroUsdc: true,
      tipJarMicroUsdc: true,
      onChainProfilePda: true,
      worldIdNullifier: true,
      humanityVerified: true,
      humanityExpiresAt: true,
      gitcoinVerified: true,
      gitcoinExpiresAt: true,
      og69Verified: true,
    },
  });

  if (users.length === 0) return result;

  const bindSummaryKeys = (
    u: {
      id: string;
      username: string | null;
      walletAddress: string | null;
      ethWalletAddress: string | null;
    },
    summary: CommenterBadgeSummary,
  ) => {
    result.set(u.id, summary);
    if (u.walletAddress?.trim()) {
      result.set(u.walletAddress.trim(), summary);
      result.set(u.walletAddress.trim().toLowerCase(), summary);
    }
    if (u.ethWalletAddress?.trim()) {
      const ethClean = u.ethWalletAddress.trim();
      result.set(ethClean, summary);
      result.set(ethClean.toLowerCase(), summary);
    }
    if (u.username?.trim()) {
      result.set(u.username.trim().toLowerCase(), summary);
    }
  };

  const memMissing: typeof users = [];
  for (const u of users) {
    if (!bypassCache) {
      const cached = cacheGet(
        authorSummaryCache,
        batchBadgeCacheKey(u.id, includePrivy),
      );
      if (cached) {
        bindSummaryKeys(u, cached);
        continue;
      }
    }
    memMissing.push(u);
  }

  if (memMissing.length === 0) return result;

  let missing: typeof users = memMissing;
  if (!bypassCache) {
    const redis = getRedis();
    if (redis) {
      try {
        const redisKeys = memMissing.map((u) =>
          batchBadgeCacheKey(u.id, includePrivy),
        );
        const values: Array<string | null> = [];
        for (let start = 0; start < redisKeys.length; start += REDIS_BATCH_CHUNK_SIZE) {
          const chunk = redisKeys.slice(start, start + REDIS_BATCH_CHUNK_SIZE);
          const chunkValues = await redis.mget(...chunk);
          values.push(...chunkValues);
        }
        const stillMissing: typeof users = [];
        for (let i = 0; i < memMissing.length; i++) {
          const u = memMissing[i];
          const raw = values[i];
          if (raw) {
            try {
              const parsed = JSON.parse(raw) as CommenterBadgeSummary;
              cacheSet(
                authorSummaryCache,
                redisKeys[i],
                parsed,
                AUTHOR_SUMMARY_L1_HYDRATION_TTL_MS,
                AUTHOR_SUMMARY_CACHE_MAX,
              );
              bindSummaryKeys(u, parsed);
              continue;
            } catch {
              // ignore corrupt cache entry
            }
          }
          stillMissing.push(u);
        }
        missing = stillMissing;
      } catch {
        // Redis unavailable — continue to DB
      }
    }
  }

  if (missing.length === 0) return result;

  const missIds = missing.map((u) => u.id);
  const walletToUserId = new Map<string, string>();
  const allWallets: string[] = [];
  for (const u of missing) {
    const sol = u.walletAddress?.trim();
    if (sol) {
      allWallets.push(sol);
      walletToUserId.set(sol, u.id);
      walletToUserId.set(sol.toLowerCase(), u.id);
    }
    const eth = u.ethWalletAddress?.trim();
    if (eth) {
      const lower = eth.toLowerCase();
      allWallets.push(lower);
      if (eth !== lower) allWallets.push(eth);
      walletToUserId.set(eth, u.id);
      walletToUserId.set(lower, u.id);
    }
  }
  const distinctWallets = Array.from(new Set(allWallets));

  const PRIVY_BATCH_LIMIT = 25;

  const [
    webCommentCounts,
    protoCommentCountsByUser,
    unlinkedProtoCountsByWallet,
    commentVoteCounts,
    memeVoteCounts,
    protoVoteCounts,
    ledgerGroups,
    protoTipsSentByUser,
    protoTipsReceivedByWallet,
    poolEarningsCounts,
    poolDonationsCounts,
    memes,
    sponsorCounts,
    protoCategories,
    streaksMap,
    privyOutcomes,
  ] = await Promise.all([
    prisma.comment.groupBy({
      by: ["userId"],
      where: { userId: { in: missIds } },
      _count: { _all: true },
    }),
    prisma.protocolComment.groupBy({
      by: ["userId"],
      where: { hidden: false, userId: { in: missIds } },
      _count: { _all: true },
    }),
    distinctWallets.length > 0
      ? prisma.protocolComment.groupBy({
          by: ["authorWallet"],
          where: {
            hidden: false,
            userId: null,
            authorWallet: { in: distinctWallets },
          },
          _count: { _all: true },
        })
      : Promise.resolve([]),
    prisma.commentVote.groupBy({
      by: ["userId"],
      where: { userId: { in: missIds } },
      _count: { _all: true },
    }),
    prisma.memeVote.groupBy({
      by: ["userId"],
      where: { userId: { in: missIds } },
      _count: { _all: true },
    }),
    prisma.protocolCommentVote.groupBy({
      by: ["userId"],
      where: { userId: { in: missIds }, value: { gt: 0 } },
      _count: { _all: true },
    }),
    prisma.userWalletLedger.groupBy({
      by: ["userId", "kind"],
      where: { userId: { in: missIds } },
      _count: { _all: true },
      _sum: { amountMicroUsdc: true },
    }),
    prisma.protocolCommentTip.groupBy({
      by: ["fromUserId"],
      where: { fromUserId: { in: missIds } },
      _count: { _all: true },
      _sum: { amountMicroUsdc: true },
    }),
    distinctWallets.length > 0
      ? prisma.protocolCommentTip.groupBy({
          by: ["toWallet"],
          where: { toWallet: { in: distinctWallets } },
          _count: { _all: true },
        })
      : Promise.resolve([]),
    prisma.prizePoolEarning.groupBy({
      by: ["userId"],
      where: { userId: { in: missIds } },
      _count: { _all: true },
    }),
    prisma.prizePoolDonation.groupBy({
      by: ["userId"],
      where: { userId: { in: missIds } },
      _count: { _all: true },
    }),
    prisma.meme.findMany({
      where: { userId: { in: missIds } },
      select: { userId: true, score: true },
    }),
    prisma.domainSponsor.groupBy({
      by: ["ownerUserId"],
      where: { ownerUserId: { in: missIds }, verified: true },
      _count: { _all: true },
    }),
    prisma.protocolComment.findMany({
      where: {
        hidden: false,
        userId: { in: missIds },
        categoryTag: { not: null },
      },
      distinct: ["userId", "categoryTag"],
      select: { userId: true, categoryTag: true },
    }),
    computeUserStreaksBatch(
      missing.map((u) => ({
        id: u.id,
        walletAddress: u.walletAddress,
        ethWalletAddress: u.ethWalletAddress,
      })),
      { lookbackDays: 90, bypassCache },
    ),
    includePrivy
      ? Promise.all(
          missing.slice(0, PRIVY_BATCH_LIMIT).map(async (u) => ({
            userId: u.id,
            outcome: isRealPrivyDid(u.privyDid)
              ? await fetchPrivyUserAccountsStrict(u.privyDid, false).catch(() => null)
              : null,
          })),
        )
      : Promise.resolve([]),
  ]);

  const webCommentByUser = new Map(
    webCommentCounts.map((r) => [r.userId, r._count._all]),
  );
  const protoCommentByUser = new Map<string, number>();
  for (const r of protoCommentCountsByUser) {
    if (r.userId) protoCommentByUser.set(r.userId, r._count._all);
  }
  for (const r of unlinkedProtoCountsByWallet) {
    const uid =
      walletToUserId.get(r.authorWallet) ??
      walletToUserId.get(r.authorWallet.toLowerCase());
    if (uid) {
      protoCommentByUser.set(
        uid,
        (protoCommentByUser.get(uid) ?? 0) + r._count._all,
      );
    }
  }

  const votesByUser = new Map<string, number>();
  for (const group of [commentVoteCounts, memeVoteCounts, protoVoteCounts]) {
    for (const r of group) {
      votesByUser.set(r.userId, (votesByUser.get(r.userId) ?? 0) + r._count._all);
    }
  }

  const ledgerByUser = new Map<
    string,
    {
      tipsSentCount: number;
      tipsSentMicroUsdc: bigint;
      tipsReceivedCount: number;
      bountiesWonCount: number;
      bountiesSponsoredCount: number;
      fundedMicroUsdc: bigint;
    }
  >();

  const ensureLedger = (uid: string) => {
    let entry = ledgerByUser.get(uid);
    if (!entry) {
      entry = {
        tipsSentCount: 0,
        tipsSentMicroUsdc: BigInt(0),
        tipsReceivedCount: 0,
        bountiesWonCount: 0,
        bountiesSponsoredCount: 0,
        fundedMicroUsdc: BigInt(0),
      };
      ledgerByUser.set(uid, entry);
    }
    return entry;
  };

  for (const g of ledgerGroups) {
    const entry = ensureLedger(g.userId);
    const cnt = g._count._all;
    const sum = g._sum.amountMicroUsdc ?? BigInt(0);
    if (g.kind === "tip_sent") {
      entry.tipsSentCount += cnt;
      entry.tipsSentMicroUsdc += absBigInt(sum);
    } else if (g.kind === "tip_received") {
      entry.tipsReceivedCount += cnt;
    } else if (g.kind === "bounty_received") {
      entry.bountiesWonCount += cnt;
    } else if (g.kind === "bounty_sponsored") {
      entry.bountiesSponsoredCount += cnt;
    } else if (
      g.kind === "fund_usdc_sol" ||
      g.kind === "fund_usdc_eth" ||
      g.kind === "fund_card"
    ) {
      if (sum > BigInt(0)) entry.fundedMicroUsdc += sum;
    }
  }

  for (const r of protoTipsSentByUser) {
    if (!r.fromUserId) continue;
    const entry = ensureLedger(r.fromUserId);
    entry.tipsSentCount += r._count._all;
    entry.tipsSentMicroUsdc += r._sum.amountMicroUsdc ?? BigInt(0);
  }
  for (const r of protoTipsReceivedByWallet) {
    const uid =
      walletToUserId.get(r.toWallet) ??
      walletToUserId.get(r.toWallet.toLowerCase());
    if (!uid) continue;
    const entry = ensureLedger(uid);
    entry.tipsReceivedCount += r._count._all;
  }

  const poolEarningsByUser = new Map(
    poolEarningsCounts.map((r) => [r.userId, r._count._all]),
  );
  const poolDonationsByUser = new Map<string, number>();
  for (const r of poolDonationsCounts) {
    if (r.userId) poolDonationsByUser.set(r.userId, r._count._all);
  }

  const memeStatsByUser = new Map<
    string,
    { count: number; maxScore: number }
  >();
  for (const m of memes) {
    const prev = memeStatsByUser.get(m.userId) ?? { count: 0, maxScore: 0 };
    prev.count += 1;
    if ((m.score ?? 0) > prev.maxScore) prev.maxScore = m.score ?? 0;
    memeStatsByUser.set(m.userId, prev);
  }

  const sponsorsByUser = new Map(
    sponsorCounts.map((r) => [r.ownerUserId, r._count._all]),
  );

  const hubsByUser = new Map<string, Set<string>>();
  for (const r of protoCategories) {
    if (!r.userId || !r.categoryTag?.trim()) continue;
    let set = hubsByUser.get(r.userId);
    if (!set) {
      set = new Set();
      hubsByUser.set(r.userId, set);
    }
    set.add(r.categoryTag.trim().toLowerCase());
  }

  const privyByUser = new Map(
    privyOutcomes.map((p) => [p.userId, p.outcome]),
  );

  const redisToWrite: Array<{ key: string; payload: string }> = [];

  for (let idx = 0; idx < missing.length; idx++) {
    const u = missing[idx];
    const ledger = ledgerByUser.get(u.id);
    const memeStats = memeStatsByUser.get(u.id);
    const sponsorCnt = sponsorsByUser.get(u.id) ?? 0;
    const streak = streaksMap.get(u.id);
    const privyOutcome = privyByUser.get(u.id) ?? null;
    const privy = privyOutcome?.ok ? privyOutcome.summary : null;

    const totalComments =
      (webCommentByUser.get(u.id) ?? 0) + (protoCommentByUser.get(u.id) ?? 0);
    const currentBalancesMicroUsdc =
      (u.reputationMicroUsdc ?? BigInt(0)) + (u.tipJarMicroUsdc ?? BigInt(0));
    const fundedMicroUsdc = ledger?.fundedMicroUsdc ?? BigInt(0);
    const maxFunded =
      currentBalancesMicroUsdc > fundedMicroUsdc
        ? currentBalancesMicroUsdc
        : fundedMicroUsdc;

    const hasSolanaWallet = Boolean(
      u.walletAddress?.trim() || (privy && privy.solanaWallets.length > 0),
    );
    const hasEthereumWallet = Boolean(
      u.ethWalletAddress?.trim() || (privy && privy.evmWallets.length > 0),
    );
    const humanityVerified =
      hasActiveHumanityVerification(u) || Boolean(u.worldIdNullifier?.trim());
    const gitcoinVerified = hasActiveGitcoinVerification(u);
    const og69Verified = Boolean(u.og69Verified);
    // M-14: Apply active OG69 $100k reputation boost consistently with TopNews & Reputation Snapshots.
    const effectiveReputationMicro =
      (u.reputationMicroUsdc ?? BigInt(0)) +
      (og69Verified ? OG69_REPUTATION_BOOST_MICRO_USDC : BigInt(0));
    const reputationUsdc = microUsdcToUsdc(effectiveReputationMicro);
    const currentStreak = streak?.currentStreak ?? 0;
    const bestStreakDays = Math.max(streak?.longestStreak ?? 0, currentStreak);

    const metrics: UserBadgeMetrics = {
      twitterConnected: Boolean(privy?.twitterConnected),
      walletConnected: hasSolanaWallet || hasEthereumWallet,
      hasSolanaWallet,
      hasEthereumWallet,
      humanityVerified,
      gitcoinVerified,
      usdcWalletFunded: maxFunded >= MIN_FUNDED_MICRO_USDC,
      onChainPassport: Boolean(u.onChainProfilePda),
      og69Verified,
      hasBioAndEmail: Boolean(u.about?.trim() && u.email?.trim()),
      totalComments,
      karma: u.karma ?? 0,
      reputationUsdc,
      tipsSentCount: ledger?.tipsSentCount ?? 0,
      tipsSentUsdc: microUsdcToUsdc(ledger?.tipsSentMicroUsdc ?? BigInt(0)),
      tipsReceivedCount: ledger?.tipsReceivedCount ?? 0,
      bountiesWonCount: ledger?.bountiesWonCount ?? 0,
      bountiesSponsoredCount:
        (ledger?.bountiesSponsoredCount ?? 0) + sponsorCnt,
      poolEarningsCount: poolEarningsByUser.get(u.id) ?? 0,
      poolDonationsCount: poolDonationsByUser.get(u.id) ?? 0,
      submissionsCount: (memeStats?.count ?? 0) + sponsorCnt,
      maxStoryPoints: memeStats?.maxScore ?? 0,
      distinctHubsCount: hubsByUser.get(u.id)?.size ?? 0,
      votesCastCount: votesByUser.get(u.id) ?? 0,
      bestStreakDays,
    };

    const earnedBadges = toEarnedEmojiBadges(evaluateUserBadges(metrics));
    const summary: CommenterBadgeSummary = {
      userId: u.id,
      username: u.username ?? null,
      reputationUsdc,
      humanityVerified,
      gitcoinVerified,
      og69Verified,
      streakDays: currentStreak,
      badges: earnedBadges,
    };

    const isDegradedPrivy =
      includePrivy &&
      isRealPrivyDid(u.privyDid) &&
      (idx >= PRIVY_BATCH_LIMIT ||
        (privyOutcome !== null && privyOutcome.configured && !privyOutcome.ok));

    if (!isDegradedPrivy) {
      const batchKey = batchBadgeCacheKey(u.id, includePrivy);
      cacheSet(
        authorSummaryCache,
        batchKey,
        summary,
        AUTHOR_SUMMARY_CACHE_TTL_MS,
        AUTHOR_SUMMARY_CACHE_MAX,
      );
      redisToWrite.push({ key: batchKey, payload: JSON.stringify(summary) });
    }

    bindSummaryKeys(u, summary);
  }

  if (redisToWrite.length > 0) {
    const redis = getRedis();
    if (redis) {
      try {
        for (let start = 0; start < redisToWrite.length; start += REDIS_BATCH_CHUNK_SIZE) {
          const chunk = redisToWrite.slice(start, start + REDIS_BATCH_CHUNK_SIZE);
          const pipe = redis.pipeline();
          for (const item of chunk) {
            pipe.set(item.key, item.payload, "EX", AUTHOR_SUMMARY_CACHE_TTL_SEC);
          }
          await pipe.exec();
        }
      } catch {
        /* optional cache */
      }
    }
  }

  return result;
}
