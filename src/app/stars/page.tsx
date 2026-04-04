import { SiteHeader } from "@/components/site-header";
import { NavPills } from "@/components/nav-pills";
import { CommentThreadClient } from "@/components/comment-thread-client";
import { CommentForm } from "@/components/comment-form";
import { StarsSearch } from "@/components/stars-search";
import { prisma } from "@/lib/prisma";
import { buildCommentTree } from "@/lib/comments";
import { ensureStarObjectByOid } from "@/lib/star-object";
import { buildSkyViewDssUrl } from "@/lib/skyview-url";

export const dynamic = "force-dynamic";

export default async function StarsPage({
  searchParams,
}: {
  searchParams: Promise<{ oid?: string; reply?: string }>;
}) {
  const sp = await searchParams;
  const oidRaw = typeof sp.oid === "string" ? sp.oid.trim() : "";
  const replyId =
    typeof sp.reply === "string" && sp.reply.length > 0 ? sp.reply : null;

  const oid = /^\d+$/.test(oidRaw) ? oidRaw : "";
  const star = oid ? await ensureStarObjectByOid(oid) : null;

  let tree: ReturnType<typeof buildCommentTree> = [];
  let parentId: string | null = null;

  if (star) {
    const rows = await prisma.comment.findMany({
      where: {
        starObjectId: star.id,
        domainId: null,
        mapPlaceId: null,
      },
      include: { user: true },
      orderBy: { createdAt: "asc" },
    });
    tree = buildCommentTree(rows);
    parentId =
      replyId && rows.some((r) => r.id === replyId) ? replyId : null;
  }

  const skyUrl =
    star != null ? buildSkyViewDssUrl(star.raDeg, star.decDeg) : null;

  const threadContext =
    star != null
      ? { mode: "star" as const, simbadOid: star.simbadOid }
      : null;

  return (
    <div className="flex min-h-full flex-col">
      <SiteHeader />
      <main className="mx-auto flex w-full max-w-6xl flex-1 flex-col gap-6 px-4 py-8">
        <NavPills active="stars" />
        <div className="border border-white/80 bg-white px-4 py-3 text-zinc-900 shadow-[4px_4px_0_0_rgba(255,255,255,0.12)]">
          <h1 className="text-sm font-bold uppercase tracking-wide text-zinc-800">
            Stars
          </h1>
          <p className="mt-1 text-sm text-zinc-700">
            Search the{" "}
            <a
              href="https://simbad.cds.unistra.fr/simbad/"
              className="text-zinc-900 underline"
              target="_blank"
              rel="noreferrer"
            >
              SIMBAD
            </a>{" "}
            catalog, preview a{" "}
            <a
              href="https://skyview.gsfc.nasa.gov/current/cgi/query.pl"
              className="text-zinc-900 underline"
              target="_blank"
              rel="noreferrer"
            >
              NASA SkyView
            </a>{" "}
            DSS2 cutout, and discuss any resolved object — same threads and karma
            as the rest of Comment Protocol.
          </p>
        </div>
        <div className="border border-white/80 bg-white p-4 shadow-[4px_4px_0_0_rgba(255,255,255,0.12)]">
          <StarsSearch />
        </div>

        {oid && !star ? (
          <div className="rounded border border-amber-400/60 bg-black/50 px-4 py-4 text-sm text-amber-100">
            No SIMBAD object found for oid <span className="font-mono">{oid}</span>.
            Try another search result.
          </div>
        ) : null}

        {star && threadContext && skyUrl ? (
          <div className="grid gap-4 lg:grid-cols-2 lg:items-start">
            <div className="space-y-2">
              <h2 className="text-xs font-semibold uppercase tracking-wider text-white/60">
                SkyView (DSS2)
              </h2>
              <div className="relative aspect-square w-full max-w-xl overflow-hidden border border-white/40 bg-black shadow-[4px_4px_0_0_rgba(255,255,255,0.08)]">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={skyUrl}
                  alt={`DSS2 image of ${star.mainId}`}
                  className="h-full w-full object-cover"
                />
                <div className="pointer-events-none absolute left-2 top-2 border border-white/80 bg-black/70 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider text-white">
                  SIMBAD
                </div>
                <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
                  <span className="text-lime-400 drop-shadow-[0_0_2px_rgba(0,0,0,0.9)] text-2xl leading-none">
                    +
                  </span>
                </div>
              </div>
              <p className="text-xs text-white/55">
                Coordinates ICRS: RA {star.raDeg.toFixed(6)}°, Dec{" "}
                {star.decDeg.toFixed(6)}° · oid {star.simbadOid}
                {star.otype ? ` · ${star.otype}` : ""}
              </p>
            </div>
            <div className="space-y-4">
              <div className="border border-white/30 bg-black/35 px-3 py-2 text-sm text-white/90">
                <span className="text-white/50">Selected · </span>
                <span className="font-medium text-lime-200">{star.mainId}</span>
              </div>
              <section className="space-y-2">
                <h2 className="text-xs font-semibold uppercase tracking-wider text-white/60">
                  Thread
                </h2>
                <CommentThreadClient
                  nodes={tree}
                  context={threadContext}
                  visualStyle="hn"
                />
              </section>
              <CommentForm
                context={threadContext}
                parentId={parentId}
                visualStyle="hn"
              />
            </div>
          </div>
        ) : !oid ? (
          <p className="rounded border border-white/20 bg-black/40 px-4 py-6 text-center text-sm text-white/75">
            Search for a star or deep-sky object above, then pick a result to load
            its SkyView image and comment thread.
          </p>
        ) : null}
      </main>
    </div>
  );
}
