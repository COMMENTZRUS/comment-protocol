"use client";

import Link from "next/link";

export type EarnedEmojiBadge = {
  id: string;
  emoji: string;
  name: string;
  description: string;
  category: string;
  rarity: string;
};

export type BadgeCategory =
  | "identity"
  | "comments"
  | "reputation"
  | "economy"
  | "community";

export type BadgeRarity =
  | "common"
  | "uncommon"
  | "rare"
  | "epic"
  | "legendary";

export type BadgeActionType =
  | "humanity"
  | "gitcoin"
  | "wallet"
  | "x"
  | "fund"
  | "bio"
  | "verify_humanity"
  | "verify_gitcoin"
  | "connect_wallet"
  | "connect_x"
  | "fund_usdc"
  | "edit_bio"
  | "verify_og69";

export type UserBadgeItem = {
  id: string;
  name: string;
  emoji: string;
  category: BadgeCategory;
  description: string;
  howToEarn?: string;
  rarity: BadgeRarity;
  unlocked: boolean;
  progress?: {
    current: number;
    target: number;
    unit: string;
  };
  action?:
    | {
        label: string;
        type: BadgeActionType;
      }
    | BadgeActionType;
};

export type UserBadgesResponse = {
  username?: string | null;
  badges: UserBadgeItem[];
  unlockedCount: number;
  totalCount: number;
  streakDays: number;
  humanityVerified: boolean;
  humanityVerifiedAt?: string | null;
  humanityConfigured?: boolean;
  gitcoinVerified: boolean;
  gitcoinVerifiedAt?: string | null;
  gitcoinScore: number | null;
  gitcoinConfigured?: boolean;
  og69Verified: boolean;
  twitterConnected?: boolean;
  twitterUsername?: string | null;
  walletConnected?: boolean;
  totalComments?: number;
  karma?: number;
  reputationUsdc?: number;
};

export type CommentAuthorBadgeFields = {
  authorBadges?: EarnedEmojiBadge[];
  authorStreakDays?: number;
  authorHumanityVerified?: boolean;
  authorGitcoinVerified?: boolean;
  authorOg69Verified?: boolean;
  authorReputationUsdc?: number;
};

type Props = {
  username?: string | null;
  badges?: EarnedEmojiBadge[] | null;
  streakDays?: number | null;
  og69Verified?: boolean | null;
  humanityVerified?: boolean | null;
  gitcoinVerified?: boolean | null;
  variant?: "light" | "dark" | "auto";
  embedMode?: boolean;
};

const SITE_ORIGIN = "https://www.commentprotocol.com";

/**
 * Compact inline badge strip rendered right after commenter usernames in threads and embeds.
 * Shows OG69 crown, active streak (2+ days), and compact 11px emoji badges with hover tooltips.
 */
export function CommenterBadgesInline({
  username,
  badges,
  streakDays,
  og69Verified,
  humanityVerified,
  gitcoinVerified,
  variant = "auto",
  embedMode = false,
}: Props) {
  const showOg69 = Boolean(og69Verified);
  const safeStreak =
    typeof streakDays === "number" && Number.isFinite(streakDays)
      ? Math.floor(streakDays)
      : 0;
  const showStreak = safeStreak >= 2;

  // Build deduplicated emoji list, filtering redundant streak/og69 badges when shown as pills
  const rawBadges = Array.isArray(badges) ? badges : [];
  const seenIds = new Set<string>();
  const filteredBadges: EarnedEmojiBadge[] = [];

  for (const b of rawBadges) {
    if (!b || !b.id || !b.emoji) continue;
    const idLower = b.id.toLowerCase();
    if (
      showOg69 &&
      (idLower === "og69" ||
        idLower === "og69_verified" ||
        idLower === "og69_holder")
    ) {
      continue;
    }
    if (showStreak && (idLower.startsWith("streak") || idLower.includes("_streak"))) {
      continue;
    }
    if (seenIds.has(b.id)) continue;
    seenIds.add(b.id);
    filteredBadges.push(b);
  }

  // Synthesize Proof of Humanity emoji badges if author booleans are set before full badge list arrives
  if (
    humanityVerified &&
    !filteredBadges.some(
      (b) =>
        b.id === "verified_human" ||
        b.id === "humanity_verified" ||
        b.id === "humanity_protocol" ||
        b.id === "humanity"
    )
  ) {
    filteredBadges.unshift({
      id: "verified_human",
      emoji: "🖐️",
      name: "Humanity Verified",
      description: "Verified unique human via Humanity Protocol palm scan",
      category: "identity",
      rarity: "rare",
    });
  }

  if (
    gitcoinVerified &&
    !filteredBadges.some(
      (b) =>
        b.id === "gitcoin_passport" ||
        b.id === "gitcoin_verified" ||
        b.id === "gitcoin"
    )
  ) {
    filteredBadges.unshift({
      id: "gitcoin_passport",
      emoji: "🪪",
      name: "Gitcoin Passport",
      description: "Verified unique human via Gitcoin / Human Passport (score 20+)",
      category: "identity",
      rarity: "rare",
    });
  }

  if (!showOg69 && !showStreak && filteredBadges.length === 0) {
    return null;
  }

  const isDark = variant === "dark";

  const og69Cls = isDark
    ? "inline-flex items-center gap-0.5 rounded-full border border-amber-500/60 bg-amber-950/70 px-1.5 py-0 text-[10px] font-bold leading-[15px] text-amber-200"
    : "inline-flex items-center gap-0.5 rounded-full border border-amber-400 bg-amber-50 px-1.5 py-0 text-[10px] font-bold leading-[15px] text-amber-900";

  const streakCls = isDark
    ? "inline-flex items-center gap-0.5 rounded-full border border-orange-500/50 bg-orange-950/70 px-1.5 py-0 text-[10px] font-bold leading-[15px] text-orange-200"
    : "inline-flex items-center gap-0.5 rounded-full border border-orange-300 bg-orange-50 px-1.5 py-0 text-[10px] font-bold leading-[15px] text-orange-800";

  const strip = (
    <span className="inline-flex flex-wrap items-center gap-1 align-middle leading-none">
      {showOg69 ? (
        <span
          className={og69Cls}
          title="OG69 Verified — Early community holder"
          aria-label="OG69 Verified"
        >
          <span aria-hidden="true">👑</span>
          <span>OG69</span>
        </span>
      ) : null}

      {showStreak ? (
        <span
          className={streakCls}
          title={`${safeStreak}-day commenting streak`}
          aria-label={`${safeStreak}-day commenting streak`}
        >
          <span aria-hidden="true">🔥</span>
          <span>{safeStreak}</span>
        </span>
      ) : null}

      {filteredBadges.length > 0 ? (
        <span className="inline-flex flex-wrap items-center gap-0.5 leading-none">
          {filteredBadges.map((badge) => (
            <span
              key={badge.id}
              title={
                badge.description
                  ? `${badge.name} — ${badge.description}`
                  : badge.name
              }
              aria-label={badge.name}
              className="inline-block text-[11px] leading-none"
            >
              {badge.emoji}
            </span>
          ))}
        </span>
      ) : null}
    </span>
  );

  const cleanUsername = username?.trim();
  if (cleanUsername) {
    const relativeHref = `/user/${encodeURIComponent(cleanUsername)}`;
    const linkTitle = `View @${cleanUsername}'s badges and profile`;
    if (embedMode) {
      return (
        <a
          href={`${SITE_ORIGIN}${relativeHref}`}
          target="_blank"
          rel="noopener noreferrer"
          title={linkTitle}
          className="inline-flex items-center no-underline"
        >
          {strip}
        </a>
      );
    }
    return (
      <Link
        href={relativeHref}
        title={linkTitle}
        className="inline-flex items-center no-underline"
      >
        {strip}
      </Link>
    );
  }

  return strip;
}
