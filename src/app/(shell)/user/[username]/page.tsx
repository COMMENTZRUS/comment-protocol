import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { AppShell } from "@/components/app-shell";
import { SiteHeader } from "@/components/site-header";
import { NavPills } from "@/components/nav-pills";
import { getUserPublicProfile } from "@/lib/user-comment-history";
import { isValidUsername, normalizeUsername } from "@/lib/username";
import { formatShortRelative } from "@/lib/relative-time";

export const dynamic = "force-dynamic";

type PageProps = {
  params: Promise<{ username: string }>;
};

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const { username: raw } = await params;
  const username = normalizeUsername(decodeURIComponent(raw));
  if (!isValidUsername(username)) {
    return { title: "User — Comment Protocol" };
  }
  return {
    title: `${username} — Comment Protocol`,
    description: `Comments by ${username} on Comment Protocol.`,
  };
}

export default async function UserProfilePage({ params }: PageProps) {
  const { username: raw } = await params;
  const username = normalizeUsername(decodeURIComponent(raw));
  if (!isValidUsername(username)) notFound();

  const profile = await getUserPublicProfile(username);
  if (!profile) notFound();

  return (
    <AppShell>
      <SiteHeader />
      <NavPills active="domains" />

      <div className="card !bg-white !p-0 overflow-hidden border-2 border-zinc-900 shadow-[4px_4px_0_0_rgba(0,0,0,0.12)]">
        <div className="border-b-2 border-zinc-900 bg-[#f6f6ef] px-4 py-4">
          <h1 className="text-sm font-bold uppercase tracking-wider text-zinc-600">User</h1>
          <div className="mt-1 flex flex-wrap items-center gap-2">
            <p className="text-2xl font-extrabold text-zinc-900">{profile.username}</p>
            {BigInt(profile.reputationMicroUsdc || "0") > BigInt(0) ? (
              <span className="rounded-full border border-blue-700 bg-blue-50 px-2 py-0.5 font-mono text-xs font-bold text-blue-800">
                $
                {(
                  BigInt(profile.reputationMicroUsdc) / BigInt(1000000)
                ).toLocaleString("en-US")}
                .
                {(
                  (BigInt(profile.reputationMicroUsdc) % BigInt(1000000)) /
                  BigInt(10000)
                )
                  .toString()
                  .padStart(2, "0")}{" "}
                Rep
              </span>
            ) : null}
          </div>
          <p className="mt-2 text-[12px] text-[#828282]">
            <span className="font-medium text-zinc-800">{profile.karma}</span> karma · joined{" "}
            {new Date(profile.createdAt).toLocaleDateString(undefined, {
              year: "numeric",
              month: "short",
              day: "numeric",
            })}
          </p>
          {profile.about ? (
            <p className="mt-2 whitespace-pre-wrap text-xs text-zinc-800">{profile.about}</p>
          ) : null}
        </div>

        <div className="border-b-2 border-zinc-900 bg-[#f6f6ef] px-4 py-3">
          <h2 className="text-xs font-bold uppercase tracking-wider text-zinc-600">Comments</h2>
        </div>

        <ul className="divide-y divide-zinc-200 bg-[#f6f6ef]">
          {profile.comments.length === 0 ? (
            <li className="px-4 py-6 text-[12px] text-[#828282]">No comments yet.</li>
          ) : (
            profile.comments.map((c) => (
              <li key={c.id} id={`c-${c.id}`} className="px-4 py-4 text-[12px] leading-snug">
                <p className="text-[11px] text-[#828282]">
                  <span className="font-medium text-zinc-700">{formatShortRelative(c.createdAt)}</span>
                  {" · "}
                  <span>{c.score} pt{c.score === 1 ? "" : "s"}</span>
                  {c.parentId ? (
                    <>
                      {" · "}
                      <span>reply</span>
                    </>
                  ) : null}
                </p>
                <p className="mt-1 whitespace-pre-wrap text-black">{c.body}</p>
                <p className="mt-2 text-[11px] text-[#828282]">
                  <Link href={c.threadUrl} className="underline hover:text-black">
                    {c.threadTitle}
                  </Link>
                </p>
              </li>
            ))
          )}
        </ul>
      </div>

      <p className="mt-4 text-center text-xs text-zinc-500">
        <Link href="/" className="underline hover:text-zinc-800">
          ← Home
        </Link>
      </p>
    </AppShell>
  );
}
