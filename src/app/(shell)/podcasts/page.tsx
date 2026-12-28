import Link from "next/link";
import { SiteHeader } from "@/components/site-header";
import { AppShell } from "@/components/app-shell";
import { NavPills } from "@/components/nav-pills";
import { PodcastsSubmit } from "@/components/podcasts-submit";
import { CommentThreadClient } from "@/components/comment-thread-client";
import { CommentForm } from "@/components/comment-form";
import { PrizePoolPanel } from "@/components/prize-pool-panel";
import { prisma } from "@/lib/prisma";
import { fetchScopedComments } from "@/lib/api-helpers";
import { isSafePodcastEmbedUrl } from "@/lib/podcast-link";

export const dynamic = "force-dynamic";

export default async function PodcastsPage({
  searchParams,
}: {
  searchParams: Promise<{ id?: string; reply?: string }>;
}) {
  const sp = await searchParams;
  const id = typeof sp.id === "string" ? sp.id.trim() : "";
  const replyId = typeof sp.reply === "string" && sp.reply.length > 0 ? sp.reply : null;

  let podcasts: Awaited<ReturnType<typeof prisma.podcast.findMany>> = [];
  let selected: Awaited<ReturnType<typeof prisma.podcast.findUnique>> = null;
  let tree: Awaited<ReturnType<typeof fetchScopedComments>>["tree"] = [];
  let parentId: string | null = null;
  let dbDegraded = false;

  try {
    podcasts = await prisma.podcast.findMany({
      orderBy: { createdAt: "desc" },
      take: 24,
    });

    selected = id
      ? await prisma.podcast.findUnique({
          where: { id },
        })
      : podcasts[0] ?? null;

    if (selected) {
      const scoped = await fetchScopedComments("podcastId", selected.id);
      tree = scoped.tree;
      parentId =
        replyId && scoped.rows.some((r) => r.id === replyId) ? replyId : null;
    }
  } catch (e) {
    console.error("[PodcastsPage] DB query failed:", e);
    dbDegraded = true;
  }

  const threadContext = selected
    ? ({ mode: "podcast" as const, podcastId: selected.id })
    : null;
  const safeEmbedUrl =
    selected && isSafePodcastEmbedUrl(selected.embedUrl) ? selected.embedUrl : null;
  const safeSourceHref =
    selected && /^https?:\/\//i.test(selected.sourceUrl) ? selected.sourceUrl : null;

  return (
    <AppShell wide>
      <SiteHeader />
      <NavPills active="podcasts" />
      <div className="card">
        <h1 className="info-heading text-base">Podcasts</h1>
        <p className="info-text mt-2">
          Share podcast/video links, embed the episode, and discuss in dedicated threads.
        </p>
      </div>

      <PodcastsSubmit />

      {dbDegraded ? (
        <div className="card card-warn text-left text-xs">
          Podcast threads are temporarily unavailable due to a brief database hiccup. Please refresh in a moment.
        </div>
      ) : null}

      <div className="card p-4">
        <h2 className="mb-2 text-xs font-bold uppercase tracking-wider text-zinc-600">
          Recent links
        </h2>
        {podcasts.length === 0 ? (
          <p className="text-sm text-zinc-600">No podcast links yet. Submit the first one.</p>
        ) : (
          <div className="flex flex-wrap gap-2">
            {podcasts.map((p) => (
              <Link
                key={p.id}
                href={`/podcasts?id=${encodeURIComponent(p.id)}`}
                className={`nav-pill ${selected?.id === p.id ? "nav-pill--active" : ""}`}
              >
                📻 {(p.title || p.sourceUrl).slice(0, 52)}
              </Link>
            ))}
          </div>
        )}
      </div>

      {selected && threadContext ? (
        <div className="card !bg-white !p-0 overflow-hidden">
          <div className="border-b-2 border-zinc-900 bg-white px-4 py-3">
            <p className="text-xs font-bold uppercase tracking-wider text-zinc-600">Now playing</p>
            <p className="mt-1 text-sm font-semibold text-zinc-900">
              {selected.title || selected.sourceUrl}
            </p>
            {safeSourceHref ? (
              <a
                href={safeSourceHref}
                target="_blank"
                rel="noreferrer noopener"
                className="text-xs text-blue-700 underline"
              >
                open source link
              </a>
            ) : null}
          </div>
          <PrizePoolPanel
            topicType="podcast"
            topicKey={selected.id}
            label={selected.title || selected.sourceUrl}
            embedded
          />
          <div className="grid gap-0 border-t-2 border-zinc-900 lg:grid-cols-2">
            <div className="border-b-2 border-zinc-900 bg-zinc-950 p-4 lg:border-b-0 lg:border-r-2">
              <h3 className="mb-3 text-xs font-bold uppercase tracking-wider text-zinc-400">
                Embed
              </h3>
              <div className="relative w-full overflow-hidden rounded-md border border-zinc-700 bg-black">
                {safeEmbedUrl ? (
                  <iframe
                    src={safeEmbedUrl}
                    title={selected.title || "podcast embed"}
                    className="h-[420px] w-full"
                    sandbox="allow-scripts allow-same-origin allow-presentation allow-popups"
                    referrerPolicy="no-referrer"
                    allow="autoplay; encrypted-media; fullscreen; picture-in-picture"
                    allowFullScreen
                  />
                ) : (
                  <p className="p-4 text-xs text-zinc-400">
                    Embed unavailable for this link.
                  </p>
                )}
              </div>
            </div>
            <div className="flex min-h-0 flex-col gap-3 bg-transparent p-3">
              <div className="flex-1 rounded-md border border-white/25 bg-black/25 px-4 py-4 backdrop-blur-[1px]">
                <h2 className="mb-3 text-xs font-bold uppercase tracking-wider text-zinc-300">
                  Discussion
                </h2>
                <CommentThreadClient nodes={tree} context={threadContext} visualStyle="hn" />
              </div>
              <div className="rounded-md border border-white/25 bg-black/25 px-4 py-4 backdrop-blur-[1px]">
                <CommentForm context={threadContext} parentId={parentId} visualStyle="hn" />
              </div>
            </div>
          </div>
        </div>
      ) : (
        <p className="panel-dark">Submit or select a podcast link to open its thread.</p>
      )}
    </AppShell>
  );
}
