import { SiteHeader } from "@/components/site-header";
import { AppShell } from "@/components/app-shell";
import { NavPills } from "@/components/nav-pills";
import { CommentThreadClient } from "@/components/comment-thread-client";
import { CommentForm } from "@/components/comment-form";
import { StarsSearch } from "@/components/stars-search";
import { StarThreadStrip } from "@/components/context-thread-strip";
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
        kalshiMarketId: null,
        chainTransactionId: null,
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
    <AppShell wide>
      <SiteHeader />
      <NavPills active="stars" />
      <div className="card">
        <h1 className="info-heading text-base">Stars</h1>
        <p className="info-text mt-2">
          Search the{" "}
          <a
            href="https://simbad.cds.unistra.fr/simbad/"
            className="font-semibold text-zinc-900 underline"
            target="_blank"
            rel="noreferrer"
          >
            SIMBAD
          </a>{" "}
          catalog, preview a{" "}
          <a
            href="https://skyview.gsfc.nasa.gov/current/cgi/query.pl"
            className="font-semibold text-zinc-900 underline"
            target="_blank"
            rel="noreferrer"
          >
            NASA SkyView
          </a>{" "}
          DSS2 cutout, and discuss any resolved object — same threads and karma
          as the rest of Comment Protocol.
        </p>
      </div>
      <div className="card p-4">
        <StarsSearch />
      </div>

        {oid && !star ? (
          <div className="card card-warn text-left">
            No SIMBAD object found for oid <span className="font-mono">{oid}</span>. Try
            another search result.
          </div>
        ) : null}

        {star && threadContext && skyUrl ? (
          <div className="card !bg-white !p-0 overflow-hidden">
            <StarThreadStrip star={star} />
            <div className="grid gap-0 border-t-2 border-zinc-900 lg:grid-cols-2">
              <div className="border-b-2 border-zinc-900 bg-zinc-950 p-4 lg:border-b-0 lg:border-r-2">
                <h3 className="mb-3 text-xs font-bold uppercase tracking-wider text-zinc-400">
                  SkyView (DSS2)
                </h3>
                <div className="relative aspect-square w-full max-w-xl overflow-hidden border-2 border-zinc-700 bg-black shadow-[4px_4px_0_0_rgba(255,255,255,0.12)]">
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
                <p className="mt-3 text-xs text-zinc-500">
                  Image credit:{" "}
                  <a
                    href="https://skyview.gsfc.nasa.gov/current/cgi/query.pl"
                    className="text-lime-300 underline"
                    target="_blank"
                    rel="noreferrer"
                  >
                    NASA SkyView
                  </a>
                  . Cutout centered on ICRS coordinates above.
                </p>
              </div>
              <div className="flex min-h-0 flex-col bg-[#f6f6ef]">
                <div className="flex-1 border-b-2 border-zinc-900 px-4 py-4">
                  <h2 className="mb-3 text-xs font-bold uppercase tracking-wider text-zinc-600">
                    Discussion
                  </h2>
                  <CommentThreadClient
                    nodes={tree}
                    context={threadContext}
                    visualStyle="hn"
                  />
                </div>
                <div className="px-4 py-4">
                  <CommentForm
                    context={threadContext}
                    parentId={parentId}
                    visualStyle="hn"
                  />
                </div>
              </div>
            </div>
          </div>
        ) : !oid ? (
          <p className="panel-dark">
            Search for a star or deep-sky object above, then pick a result to load
            its SkyView image and comment thread.
          </p>
        ) : null}
    </AppShell>
  );
}
