import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { AppShell } from "@/components/app-shell";
import { SiteHeader } from "@/components/site-header";
import { NavPills } from "@/components/nav-pills";
import { UserBadgesPanel } from "@/components/user-badges-panel";
import type {
  EarnedEmojiBadge,
  UserBadgesResponse,
} from "@/components/commenter-badges-inline";
import { getUserPublicProfile } from "@/lib/user-comment-history";
import { isValidUsername, normalizeUsername } from "@/lib/username";
import { formatShortRelative } from "@/lib/relative-time";

export const revalidate = 30;

type PageProps = {
  params: Promise<{ username: string }>;
};

type PublicProfileExtraFields = {
  humanityVerified?: boolean;
  gitcoinVerified?: boolean;
  gitcoinScore?: number | null;
  og69Verified?: boolean;
  streakDays?: number;
  twitterUsername?: string | null;
  badges?: EarnedEmojiBadge[];
  earnedBadges?: EarnedEmojiBadge[];
  badgeCatalog?: UserBadgesResponse;
};

function safeDecodeParam(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

export async function generateMetadata({
  params,
}: PageProps): Promise<Metadata> {
  const { username: raw } = await params;
  const decoded = safeDecodeParam(raw);
  if (!decoded) {
    return { title: "User — Comment Protocol" };
  }
  const username = normalizeUsername(decoded);
  if (!isValidUsername(username)) {
    return { title: "User — Comment Protocol" };
  }
  return {
    title: `${username} — Comment Protocol`,
    description: `Comments, badges, and Proof of Humanity profile for ${username} on Comment Protocol.`,
  };
}

export default async function UserProfilePage({ params }: PageProps) {
  const { username: raw } = await params;
  const decoded = safeDecodeParam(raw);
  if (!decoded) notFound();
  const username = normalizeUsername(decoded);
  if (!isValidUsername(username)) notFound();

  let profile: Awaited<ReturnType<typeof getUserPublicProfile>> = null;
  let dbUnavailable = false;
  try {
    profile = await getUserPublicProfile(username);
  } catch (e) {
    console.error("[UserProfilePage] Failed to load public profile:", e);
    dbUnavailable = true;
  }

  if (dbUnavailable) {
    return (
      <AppShell>
        <SiteHeader />
        <NavPills active="domains" />
        <div className="card card-warn text-center">
          <p className="font-semibold text-zinc-900">
            Profile temporarily unavailable.
          </p>
          <p className="mt-1 text-xs text-zinc-700">
            We couldn&apos;t load <span className="font-mono">@{username}</span> right now.
            Please refresh in a moment.
          </p>
          <p className="mt-3 text-xs">
            <Link href="/" className="font-semibold underline">
              ← Home
            </Link>
          </p>
        </div>
      </AppShell>
    );
  }
  if (!profile) notFound();

  const extra = profile as typeof profile & PublicProfileExtraFields;
  const streakDays =
    typeof extra.streakDays === "number" && Number.isFinite(extra.streakDays)
      ? extra.streakDays
      : extra.badgeCatalog?.streakDays ?? 0;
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
  const twitterUsername =
    extra.twitterUsername ?? extra.badgeCatalog?.twitterUsername ?? null;

  return (
    <AppShell>
      <SiteHeader />
      <NavPills active="domains" />

      <div className="space-y-4">
        <div className="card !bg-white !p-0 overflow-hidden border-2 border-zinc-900 shadow-[4px_4px_0_0_rgba(0,0,0,0.12)]">
          <div className="border-b-2 border-zinc-900 bg-[#f6f6ef] px-4 py-4">
            <h1 className="text-sm font-bold uppercase tracking-wider text-zinc-600">
              User
            </h1>
            <div className="mt-1 flex flex-wrap items-center gap-2">
              <p className="text-2xl font-extrabold text-zinc-900">
                {profile.username}
              </p>
              {og69Verified ? (
                <span className="inline-flex items-center gap-1 rounded-full border border-amber-400 bg-amber-50 px-2 py-0.5 text-xs font-bold text-amber-900">
                  👑 OG69
                </span>
              ) : null}
              {streakDays >= 2 ? (
                <span className="inline-flex items-center gap-1 rounded-full border border-orange-300 bg-orange-50 px-2 py-0.5 text-xs font-bold text-orange-800">
                  🔥 {streakDays}-day streak
                </span>
              ) : null}
              {humanityVerified ? (
                <span className="inline-flex items-center gap-1 rounded-full border border-emerald-400 bg-emerald-50 px-2 py-0.5 text-xs font-bold text-emerald-800">
                  ✓ 🖐️ Humanity Verified
                </span>
              ) : null}
              {gitcoinVerified ? (
                <span className="inline-flex items-center gap-1 rounded-full border border-blue-300 bg-blue-50 px-2 py-0.5 text-xs font-bold text-blue-800">
                  ✓ 🪪 Gitcoin Passport
                  {typeof gitcoinScore === "number"
                    ? ` (${gitcoinScore.toFixed(1)})`
                    : ""}
                </span>
              ) : null}
              {twitterUsername ? (
                <a
                  href={`https://x.com/${encodeURIComponent(twitterUsername)}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 rounded-full border border-sky-300 bg-sky-50 px-2 py-0.5 text-xs font-bold text-sky-800 hover:underline"
                >
                  🐦 @{twitterUsername}
                </a>
              ) : null}
              {profile.reputationUsdc > 0 ? (
                <span className="rounded-full border border-blue-700 bg-blue-50 px-2 py-0.5 font-mono text-xs font-bold text-blue-800">
                  $
                  {profile.reputationUsdc.toLocaleString("en-US", {
                    minimumFractionDigits: 2,
                    maximumFractionDigits: 2,
                  })}{" "}
                  Rep
                </span>
              ) : null}
            </div>
            <p className="mt-2 text-[12px] text-[#828282]">
              <span className="font-medium text-zinc-800">{profile.karma}</span>{" "}
              karma · joined{" "}
              {new Date(profile.createdAt).toLocaleDateString(undefined, {
                year: "numeric",
                month: "short",
                day: "numeric",
              })}
            </p>
            {profile.about ? (
              <p className="mt-2 whitespace-pre-wrap text-xs text-zinc-800">
                {profile.about}
              </p>
            ) : null}
          </div>

          <div className="border-b-2 border-zinc-900 bg-[#f6f6ef] px-4 py-3">
            <h2 className="text-xs font-bold uppercase tracking-wider text-zinc-600">
              Comments
            </h2>
          </div>

          <ul className="divide-y divide-zinc-200 bg-[#f6f6ef]">
            {profile.comments.length === 0 ? (
              <li className="px-4 py-6 text-[12px] text-[#828282]">
                No comments yet.
              </li>
            ) : (
              profile.comments.map((c) => (
                <li
                  key={c.id}
                  id={`c-${c.id}`}
                  className="px-4 py-4 text-[12px] leading-snug"
                >
                  <p className="text-[11px] text-[#828282]">
                    <span className="font-medium text-zinc-700">
                      {formatShortRelative(c.createdAt)}
                    </span>
                    {" · "}
                    <span>
                      {c.score} pt{c.score === 1 ? "" : "s"}
                    </span>
                    {c.parentId ? (
                      <>
                        {" · "}
                        <span>reply</span>
                      </>
                    ) : null}
                  </p>
                  <p className="mt-1 whitespace-pre-wrap text-black">
                    {c.body}
                  </p>
                  <p className="mt-2 text-[11px] text-[#828282]">
                    {/^https?:\/\//i.test(c.threadUrl) ? (
                      <a
                        href={c.threadUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="underline hover:text-black"
                      >
                        {c.threadTitle}
                      </a>
                    ) : (
                      <Link href={c.threadUrl} className="underline hover:text-black">
                        {c.threadTitle}
                      </Link>
                    )}
                  </p>
                </li>
              ))
            )}
          </ul>
        </div>

        {/* Read-only Categorized Commenter Badges Showcase */}
        <UserBadgesPanel
          isOwner={false}
          username={profile.username}
          initialData={extra.badgeCatalog ?? null}
        />
      </div>

      <p className="mt-4 text-center text-xs text-zinc-500">
        <Link href="/" className="underline hover:text-zinc-800">
          ← Home
        </Link>
      </p>
    </AppShell>
  );
}
