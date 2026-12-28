import { AppShell } from "@/components/app-shell";
import { SiteHeader } from "@/components/site-header";
import { NavPills } from "@/components/nav-pills";
import { UserBadgesPanel } from "@/components/user-badges-panel";
import { ReputationSnapshotCard } from "@/components/reputation-snapshot-card";
import type {
  BadgeCategory,
  BadgeRarity,
  EarnedEmojiBadge,
  UserBadgesResponse,
} from "@/components/commenter-badges-inline";
import Link from "next/link";
import { getReputationPassport } from "@/lib/protocol/reputation";
import { notFound } from "next/navigation";

export const revalidate = 30;

type Props = { params: Promise<{ wallet: string }> };

type PassportExtraFields = {
  username?: string | null;
  humanityVerified?: boolean;
  humanityVerifiedAt?: string | null;
  gitcoinVerified?: boolean;
  gitcoinScore?: number | null;
  gitcoinVerifiedAt?: string | null;
  og69Verified?: boolean;
  streakDays?: number;
  badges?: EarnedEmojiBadge[];
  earnedBadges?: EarnedEmojiBadge[];
  badgeCatalog?: UserBadgesResponse;
};

function buildFallbackBadgesPayload(
  extra: PassportExtraFields,
  wallet: string
): UserBadgesResponse | null {
  if (extra.badgeCatalog) return extra.badgeCatalog;
  const list = extra.earnedBadges ?? extra.badges;
  if (!Array.isArray(list) || list.length === 0) return null;
  return {
    username: extra.username ?? `${wallet.slice(0, 6)}…${wallet.slice(-4)}`,
    badges: list.map((b) => ({
      id: b.id,
      emoji: b.emoji,
      name: b.name,
      description: b.description,
      category: (b.category as BadgeCategory) || "community",
      rarity: (b.rarity as BadgeRarity) || "common",
      unlocked: true,
    })),
    unlockedCount: list.length,
    totalCount: list.length,
    streakDays: extra.streakDays ?? 0,
    humanityVerified: Boolean(extra.humanityVerified),
    gitcoinVerified: Boolean(extra.gitcoinVerified),
    gitcoinScore:
      typeof extra.gitcoinScore === "number" ? extra.gitcoinScore : null,
    og69Verified: Boolean(extra.og69Verified),
  };
}

export default async function PassportPage({ params }: Props) {
  const { wallet: raw } = await params;
  let wallet: string;
  try {
    wallet = decodeURIComponent(raw);
  } catch {
    notFound();
  }
  if (wallet.length < 32) notFound();

  let passport: Awaited<ReturnType<typeof getReputationPassport>> = null;
  let dbUnavailable = false;
  try {
    passport = await getReputationPassport(wallet);
  } catch (e) {
    console.error("[PassportPage] Failed to load reputation passport:", e);
    dbUnavailable = true;
  }

  if (dbUnavailable) {
    return (
      <AppShell wide>
        <SiteHeader bottomPrivacy={false} />
        <NavPills active="domains" />
        <div className="mx-auto max-w-3xl">
          <div className="card card-warn text-center">
            <p className="font-semibold text-zinc-900">
              Reputation passport is temporarily unavailable.
            </p>
            <p className="mt-1 text-xs text-zinc-700">
              The database is briefly unreachable. Please refresh in a moment.
            </p>
            <p className="mt-3 text-xs">
              <Link href="/" className="font-semibold underline">
                ← Back to Home
              </Link>
            </p>
          </div>
        </div>
      </AppShell>
    );
  }
  if (!passport) notFound();

  const extra = passport as typeof passport & PassportExtraFields;

  const topCategories = Object.entries(passport.categoryReputation)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5);

  const solTips = Number(passport.totalTipsSolLamports) / 1e9;
  const humanityVerified = Boolean(
    extra.humanityVerified ?? extra.badgeCatalog?.humanityVerified
  );
  const gitcoinVerified = Boolean(
    extra.gitcoinVerified ?? extra.badgeCatalog?.gitcoinVerified
  );
  const gitcoinScore =
    extra.gitcoinScore ?? extra.badgeCatalog?.gitcoinScore ?? null;
  const og69Verified = Boolean(
    extra.og69Verified ?? extra.badgeCatalog?.og69Verified
  );
  const streakDays =
    typeof extra.streakDays === "number" && Number.isFinite(extra.streakDays)
      ? extra.streakDays
      : extra.badgeCatalog?.streakDays ?? 0;

  const isVerifiedHuman =
    humanityVerified || gitcoinVerified || passport.verifiedHuman;

  const verifiedHumanLabel =
    humanityVerified && gitcoinVerified
      ? `🖐️ Humanity Protocol + 🪪 Gitcoin Passport${
          typeof gitcoinScore === "number"
            ? ` (score ${gitcoinScore.toFixed(1)})`
            : ""
        }`
      : humanityVerified
        ? "🖐️ Humanity Protocol (Hand Scan)"
        : gitcoinVerified
          ? `🪪 Gitcoin Passport${
              typeof gitcoinScore === "number"
                ? ` (score ${gitcoinScore.toFixed(1)})`
                : ""
            }`
          : passport.verifiedHuman
            ? "Yes (Proof of Humanity)"
            : "Not yet verified";

  const initialBadges = buildFallbackBadgesPayload(extra, wallet);

  return (
    <AppShell wide>
      <SiteHeader bottomPrivacy={false} />
      <NavPills active="domains" />
      <section className="mx-auto max-w-3xl space-y-4">
        <div className="card border-2 border-zinc-900 bg-white p-5">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h1 className="section-heading">Reputation passport</h1>
              <p className="mt-1 text-xs text-zinc-500">
                Cross-app trust profile — Proof of Humanity, streaks, and
                reputation across Comment Protocol apps.
              </p>
            </div>

            {extra.username ? (
              <Link
                href={`/user/${encodeURIComponent(extra.username)}`}
                className="border-2 border-zinc-900 bg-white px-3 py-1 text-xs font-bold text-zinc-900 shadow-[2px_2px_0_#18181b] hover:bg-zinc-100"
              >
                @{extra.username} →
              </Link>
            ) : null}
          </div>

          <div className="mt-3 break-all rounded border border-zinc-200 bg-zinc-50 px-3 py-2 font-mono text-xs text-zinc-800">
            {wallet}
          </div>

          {/* Proof of Humanity & Streak Pill Strip */}
          <div className="mt-3 flex flex-wrap items-center gap-2">
            {humanityVerified ? (
              <span className="inline-flex items-center gap-1 rounded-full border border-emerald-400 bg-emerald-50 px-2.5 py-0.5 text-xs font-bold text-emerald-800">
                ✓ 🖐️ Humanity Protocol Verified
              </span>
            ) : null}
            {gitcoinVerified ? (
              <span className="inline-flex items-center gap-1 rounded-full border border-blue-300 bg-blue-50 px-2.5 py-0.5 text-xs font-bold text-blue-800">
                ✓ 🪪 Gitcoin Passport
                {typeof gitcoinScore === "number"
                  ? ` (score ${gitcoinScore.toFixed(1)})`
                  : ""}
              </span>
            ) : null}
            {!humanityVerified && !gitcoinVerified && passport.verifiedHuman ? (
              <span className="inline-flex items-center gap-1 rounded-full border border-emerald-400 bg-emerald-50 px-2.5 py-0.5 text-xs font-bold text-emerald-800">
                ✓ Verified Human
              </span>
            ) : null}
            {og69Verified ? (
              <span className="inline-flex items-center gap-1 rounded-full border border-amber-400 bg-amber-50 px-2.5 py-0.5 text-xs font-bold text-amber-900">
                👑 OG69
              </span>
            ) : null}
            {streakDays >= 2 ? (
              <span className="inline-flex items-center gap-1 rounded-full border border-orange-300 bg-orange-50 px-2.5 py-0.5 text-xs font-bold text-orange-800">
                🔥 {streakDays}-day streak
              </span>
            ) : null}
          </div>

          <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4">
            {[
              { label: "Reputation", value: passport.protocolReputationScore },
              ...(passport.agentReputationScore > 0
                ? [
                    {
                      label: "Agent reputation",
                      value: passport.agentReputationScore,
                    },
                  ]
                : []),
              { label: "Comments", value: passport.commentCount },
              {
                label: "Streak",
                value: streakDays > 0 ? `🔥 ${streakDays}d` : "0d",
              },
              { label: "Humanity tier", value: passport.humanityTier },
              { label: "Tips received", value: passport.tipsReceived },
              { label: "Notes accepted", value: passport.helpfulNotesAccepted },
              { label: "Reports upheld", value: passport.reportsUpheld },
            ].map((s) => (
              <div
                key={s.label}
                className="rounded border border-zinc-200 bg-zinc-50/70 p-3"
              >
                <div className="text-[11px] text-zinc-500">{s.label}</div>
                <div className="mt-0.5 text-lg font-bold text-zinc-900">
                  {s.value}
                </div>
              </div>
            ))}
          </div>

          <div className="mt-4 space-y-1.5 border-t border-zinc-200 pt-3 text-xs text-zinc-700">
            <p>
              Verified human:{" "}
              <strong
                className={
                  isVerifiedHuman ? "text-emerald-800" : "text-zinc-900"
                }
              >
                {verifiedHumanLabel}
              </strong>
            </p>
            <p>
              On-chain profile:{" "}
              <strong className="text-zinc-900">
                {passport.onChainProfileExists ? "Yes" : "No"}
              </strong>
            </p>
            {solTips > 0 ? (
              <p>
                Total SOL tips:{" "}
                <strong className="text-zinc-900">{solTips.toFixed(4)}</strong>
              </p>
            ) : null}
            <p>
              Apps:{" "}
              <strong className="text-zinc-900">
                {passport.appsUsed.join(", ") || "—"}
              </strong>
            </p>
          </div>

          {topCategories.length > 0 ? (
            <div className="mt-4 border-t border-zinc-200 pt-3">
              <h2 className="text-xs font-bold uppercase tracking-wider text-zinc-600">
                Top categories
              </h2>
              <ul className="mt-2 flex flex-wrap gap-2 text-xs">
                {topCategories.map(([cat, score]) => (
                  <li
                    key={cat}
                    className="rounded-full border border-zinc-300 bg-zinc-50 px-2.5 py-0.5 font-semibold text-zinc-800"
                  >
                    {cat}: {score}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          <p className="mt-4 text-[11px] text-zinc-500">
            JSON:{" "}
            <a
              href={`/api/v1/reputation/${encodeURIComponent(wallet)}`}
              target="_blank"
              rel="noopener noreferrer"
              className="underline hover:text-zinc-900"
            >
              /api/v1/reputation/{wallet.slice(0, 8)}…
            </a>
          </p>
        </div>

        {/* Read-only Badges Showcase (loads via username if linked, or displays passport earned badges) */}
        {extra.username || initialBadges ? (
          <UserBadgesPanel
            isOwner={false}
            username={extra.username ?? undefined}
            initialData={initialBadges}
          />
        ) : null}

        {/* Daily On-Chain Reputation Snapshot (in-browser WebCrypto RFC-6962 Merkle verification) */}
        <ReputationSnapshotCard
          wallet={wallet}
          isOwner={false}
          onChainProfileExists={passport.onChainProfileExists}
        />
      </section>
    </AppShell>
  );
}
