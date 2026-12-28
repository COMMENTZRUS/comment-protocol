import { SiteHeader } from "@/components/site-header";
import { AppShell } from "@/components/app-shell";
import { NavPills } from "@/components/nav-pills";
import { CommentThreadClient } from "@/components/comment-thread-client";
import { CommentForm } from "@/components/comment-form";
import { StarsSearch } from "@/components/stars-search";
import { StarsSkyViewCutout } from "@/components/stars-skyview-cutout";
import { StarThreadStrip } from "@/components/context-thread-strip";
import { PrizePoolPanel } from "@/components/prize-pool-panel";
import { fetchScopedComments } from "@/lib/api-helpers";
import { ensureStarObjectByOid } from "@/lib/star-object";
import { buildAladinHipsUrl, buildSkyViewProxyUrl } from "@/lib/skyview-url";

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

  const oid = /^(?:\d+|const:[a-z0-9-]+)$/i.test(oidRaw) ? oidRaw : "";
  let star: Awaited<ReturnType<typeof ensureStarObjectByOid>> = null;
  let loadError: string | null = null;
  if (oid) {
    try {
      star = await ensureStarObjectByOid(oid);
    } catch (e) {
      console.error("[StarsPage] Failed to load star object:", e);
      loadError =
        process.env.NODE_ENV !== "production" && e instanceof Error
          ? e.message
          : "Could not load object right now. Please try again in a moment.";
    }
  }

  let tree: Awaited<ReturnType<typeof fetchScopedComments>>["tree"] = [];
  let parentId: string | null = null;
  let dbDegraded = false;

  if (star) {
    try {
      const scoped = await fetchScopedComments("starObjectId", star.id);
      tree = scoped.tree;
      parentId =
        replyId && scoped.rows.some((r) => r.id === replyId) ? replyId : null;
    } catch (e) {
      console.error("[StarsPage] DB comments query failed:", e);
      dbDegraded = true;
    }
  }

  const isConstellation =
    star != null &&
    (star.otype === "Constellation" || star.simbadOid.startsWith("const:"));
  const cutoutSizeDeg = isConstellation ? 12 : 0.5;

  const skyUrl =
    star != null
      ? buildSkyViewProxyUrl(star.raDeg, star.decDeg, {
          sizeDeg: cutoutSizeDeg,
        })
      : null;
  const directSkyUrl =
    star != null
      ? buildAladinHipsUrl(star.raDeg, star.decDeg, {
          sizeDeg: cutoutSizeDeg,
        })
      : null;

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
            href="https://simbad.cfa.harvard.edu/simbad/"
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
          DSS2 cutout, and discuss stars or constellations with the same thread
          model and karma
          as the rest of Comment Protocol.
        </p>
      </div>
      <div className="card p-4">
        <StarsSearch />
      </div>

        {oid && loadError ? (
          <div className="card card-warn text-left">
            Could not load oid <span className="font-mono">{oid}</span>:{" "}
            {loadError}
          </div>
        ) : oid && !star ? (
          <div className="card card-warn text-left">
            No object found for oid <span className="font-mono">{oid}</span>. Try
            another search result.
          </div>
        ) : null}

        {star && threadContext && skyUrl ? (
          <div className="card !bg-white !p-0 overflow-hidden">
            <StarThreadStrip star={star} />
            <PrizePoolPanel
              topicType="star"
              topicKey={star.simbadOid}
              label={star.label || star.mainId}
              embedded
            />
            <div className="grid gap-0 border-t-2 border-zinc-900 lg:grid-cols-2">
              <div className="border-b-2 border-zinc-900 bg-zinc-950 p-4 lg:border-b-0 lg:border-r-2">
                <h3 className="mb-3 text-xs font-bold uppercase tracking-wider text-zinc-400">
                  DSS2 Color Sky Cutout ({cutoutSizeDeg}° FOV)
                </h3>
                <StarsSkyViewCutout
                  skyUrl={skyUrl}
                  directUrl={directSkyUrl ?? undefined}
                  objectLabel={star.label || star.mainId}
                />
                <p className="mt-3 text-xs text-zinc-500">
                  Image credit:{" "}
                  <a
                    href="https://aladin.cds.unistra.fr/"
                    className="text-lime-300 underline"
                    target="_blank"
                    rel="noreferrer"
                  >
                    CDS Aladin (DSS2 Color)
                  </a>
                  . Cutout centered on ICRS coordinates above.
                </p>
              </div>
              <div className="flex min-h-0 flex-col bg-[#f6f6ef]">
                <div className="flex-1 border-b-2 border-zinc-900 px-4 py-4">
                  <h2 className="mb-3 text-xs font-bold uppercase tracking-wider text-zinc-600">
                    Discussion
                  </h2>
                  {dbDegraded ? (
                    <p className="mb-3 rounded border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900">
                      Comments are temporarily unavailable. Please refresh in a moment.
                    </p>
                  ) : null}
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
            Search for a star or constellation above, then pick a result to load
            image + comment thread.
          </p>
        ) : null}
    </AppShell>
  );
}
