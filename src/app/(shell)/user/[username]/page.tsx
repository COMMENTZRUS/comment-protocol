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

function safeDecodeParam(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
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
    description: `Comments by ${username} on Comment Protocol.`,
  };
}

export default async function UserProfilePage({ params }: PageProps) {
  const { username: raw } = await params;
  const decoded = safeDecodeParam(raw);
  if (!decoded) notFound();
  const username = normalizeUsername(decoded);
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
          <p className="mt-1 text-2xl font-extrabold text-zinc-900">{profile.username}</p>
          <p className="mt-2 text-[12px] text-[#828282]">
            <span className="font-medium text-zinc-800">{profile.karma}</span> karma · joined{" "}
            {new Date(profile.createdAt).toLocaleDateString(undefined, {
              year: "numeric",
              month: "short",
              day: "numeric",
            })}
          </p>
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
