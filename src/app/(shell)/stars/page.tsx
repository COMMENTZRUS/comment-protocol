import { SiteHeader } from "@/components/site-header";
import { AppShell } from "@/components/app-shell";
import { NavPills } from "@/components/nav-pills";
import { CommentThreadClient } from "@/components/comment-thread-client";
import { CommentForm } from "@/components/comment-form";
import { StarsSearch } from "@/components/stars-search";
import { StarsSkyViewCutout } from "@/components/stars-skyview-cutout";
import { StarThreadStrip } from "@/components/context-thread-strip";
import { PrizePoolPanel } from "@/components/prize-pool-panel";
import { prisma } from "@/lib/prisma";
import { buildCommentTree } from "@/lib/comments";
import { constellationOid, getConstellationByOid } from "@/lib/constellations";
import { simbadFetchByOid } from "@/lib/simbad-tap";
import { buildSkyViewDssUrl, buildSkyViewProxyUrl } from "@/lib/skyview-url";

export const dynamic = "force-dynamic";

type DisplayStarObject = {
  id: string | null;
  simbadOid: string;
  mainId: string;
  raDeg: number;
  decDeg: number;
  otype: string;
  label: string;
};

const VALID_OID_RE = /^(?:\d{1,18}|const:[a-z0-9-]{1,40})$/i;

/** Read-only star lookup for GET /stars (never writes to DB during unauthenticated page render). */
async function loadStarReadOnly(oid: string): Promise<DisplayStarObject | null> {
  const cleaned = oid.trim();
  const constellation = getConstellationByOid(cleaned);
  if (constellation) {
    const constOid = constellationOid(constellation.slug);
    const existing = await prisma.starObject.findUnique({
      where: { simbadOid: constOid },
    });
    if (existing) {
      return existing;
    }
    return {
      id: null,
      simbadOid: constOid,
      mainId: constellation.name,
      raDeg: constellation.raDeg,
      decDeg: constellation.decDeg,
      otype: "Constellation",
      label: "constellation",
    };
  }

  if (!/^\d{1,18}$/.test(cleaned)) return null;
  const existing = await prisma.starObject.findUnique({
    where: { simbadOid: cleaned },
  });
  if (existing) return existing;

  const row = await simbadFetchByOid(cleaned);
  if (!row) return null;
  return {
    id: null,
    simbadOid: row.simbadOid,
    mainId: row.mainId,
    raDeg: row.raDeg,
    decDeg: row.decDeg,
    otype: row.otype,
    label: row.commonName?.trim() ?? "",
  };
}

export default async function StarsPage({
  searchParams,
}: {
  searchParams: Promise<{ oid?: string; reply?: string }>;
}) {
  const sp = await searchParams;
  const oidRaw = typeof sp.oid === "string" ? sp.oid.trim() : "";
  const replyId =
    typeof sp.reply === "string" && sp.reply.length > 0 ? sp.reply : null;

  const oid = VALID_OID_RE.test(oidRaw) ? oidRaw : "";
  let star: DisplayStarObject | null = null;
  let loadError: string | null = null;
  if (oid) {
    try {
      star = await loadStarReadOnly(oid);
    } catch (e) {
      console.error("[stars/page] failed to load star oid:", oid, e);
      loadError = "Could not load astronomical object data right now. Please try again later.";
    }
  }

  let tree: ReturnType<typeof buildCommentTree> = [];
  let parentId: string | null = null;

  if (star?.id) {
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
    star != null ? buildSkyViewProxyUrl(star.raDeg, star.decDeg) : null;
  const directSkyUrl =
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
                  SkyView (DSS2)
                </h3>
                <StarsSkyViewCutout
                  skyUrl={skyUrl}
                  directUrl={directSkyUrl ?? undefined}
                  objectLabel={star.label || star.mainId}
                />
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
            Search for a star or constellation above, then pick a result to load
            image + comment thread.
          </p>
        ) : null}
    </AppShell>
  );
}
