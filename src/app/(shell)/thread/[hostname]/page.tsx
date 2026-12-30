import Link from "next/link";
import { notFound } from "next/navigation";
import { SiteHeader } from "@/components/site-header";
import { NavPills } from "@/components/nav-pills";
import { HowItWorks } from "@/components/how-it-works";
import { AppShell } from "@/components/app-shell";
import { PrizePoolPanel } from "@/components/prize-pool-panel";
import { DomainSponsorBanner } from "@/components/domain-sponsor-banner";
import { CommentThreadClient } from "@/components/comment-thread-client";
import { CommentForm } from "@/components/comment-form";
import { prisma } from "@/lib/prisma";
import { loadDomainThreadData } from "@/lib/api-helpers";
import { countUniqueDomainMembers } from "@/lib/domain-members";
import { getTopNewsAggregateMetrics } from "@/lib/prize-pools/topnews-aggregate";
import { apexHostCandidates, decodeHostnameParam, stripWww } from "@/lib/hostname";
import { normalizePageUrl } from "@/lib/page-url";

export const revalidate = 30;

export default async function ThreadPage({
  params,
  searchParams,
}: {
  params: Promise<{ hostname: string }>;
  searchParams: Promise<{ reply?: string; url?: string }>;
}) {
  const { hostname: raw } = await params;
  const sp = await searchParams;
  const hostname = decodeHostnameParam(raw);
  if (!hostname) notFound();
  const replyId = typeof sp.reply === "string" && sp.reply.length > 0 ? sp.reply : null;
  const pageUrl = normalizePageUrl(sp.url);

  const candidates = apexHostCandidates(hostname);
  let domain: Awaited<
    ReturnType<typeof prisma.domain.findFirst<{ include: { pool: true } }>>
  > = null;
  let dbUnavailable = false;
  try {
    domain = await prisma.domain.findFirst({
      where: { hostname: { in: candidates } },
      include: { pool: true },
      orderBy: { createdAt: "asc" },
    });
  } catch (e) {
    console.error("[ThreadPage] Failed to load domain:", e);
    dbUnavailable = true;
  }

  if (dbUnavailable) {
    return (
      <AppShell wide>
        <SiteHeader />
        <NavPills active="domains" />
        <div className="card card-warn text-center">
          <p className="font-semibold text-zinc-900">
            This thread is temporarily unavailable.
          </p>
          <p className="mt-1 text-xs text-zinc-700">
            We couldn&apos;t reach the database for{" "}
            <span className="font-mono">{hostname}</span>. Please refresh in a moment.
          </p>
          <p className="mt-3 text-xs">
            <Link href="/" className="font-semibold underline">
              ← Back to Home
            </Link>
          </p>
        </div>
      </AppShell>
    );
  }
  if (!domain) notFound();

  const apex = stripWww(domain.hostname);
  let rows: Awaited<ReturnType<typeof loadDomainThreadData>>["rows"] = [];
  let protocolComments: Awaited<ReturnType<typeof loadDomainThreadData>>["protocolComments"] = [];
  let sponsor: Awaited<ReturnType<typeof loadDomainThreadData>>["sponsor"] = null;
  let tree: Awaited<ReturnType<typeof loadDomainThreadData>>["tree"] = [];
  let parentId: string | null = null;
  let threadDegraded = false;
  try {
    const loaded = await loadDomainThreadData(domain.id, domain.hostname, {
      pageUrl,
      replyId,
    });
    rows = loaded.rows;
    protocolComments = loaded.protocolComments;
    sponsor = loaded.sponsor;
    tree = loaded.tree;
    parentId = loaded.parentId;
  } catch (e) {
    console.error("[ThreadPage] Failed to load thread data:", e);
    threadDegraded = true;
  }
  const baseMemberCount = countUniqueDomainMembers(rows, protocolComments);
  const topNewsMetrics =
    stripWww(domain.hostname) === "topnews.network"
      ? await getTopNewsAggregateMetrics().catch(() => ({
          totalMicroUsdc: BigInt(0),
          memberCount: 0,
        }))
      : null;
  const uniqueMemberCount = Math.max(
    baseMemberCount,
    topNewsMetrics?.memberCount ?? 0,
  );

  return (
    <AppShell wide>
      <SiteHeader />
      <NavPills active="domains" />
      <HowItWorks />
      <div className="card w-full min-w-0 !bg-white !p-0 overflow-hidden">
        <PrizePoolPanel
          topicType="domain"
          topicKey={domain.hostname}
          label={domain.hostname}
          embedded
          headerBar={{
            title: domain.hostname,
            memberCount: uniqueMemberCount,
            commentCount: Math.max(
              domain.pool?.commentCount ?? 0,
              rows.length + protocolComments.length
            ),
          }}
        />
        {sponsor && (
          <DomainSponsorBanner
            sponsor={{
              hostname: sponsor.hostname,
              brandName: sponsor.brandName,
              description: sponsor.description,
              ctaLabel: sponsor.ctaLabel,
              ctaUrl: sponsor.ctaUrl,
              pinnedNote: sponsor.pinnedNote,
              verifiedAt: sponsor.verifiedAt?.toISOString() ?? null,
            }}
          />
        )}
        <div className="min-w-0 border-b-2 border-zinc-900 bg-white px-3 py-3 sm:px-4 sm:py-4">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-xs font-bold uppercase tracking-wider text-zinc-600">
              Discussion
            </h2>
            <div className="flex flex-wrap items-center gap-3 text-[11px] font-semibold">
              {!sponsor && (
                <Link
                  href={`/sponsors?domain=${encodeURIComponent(apex)}`}
                  className="text-emerald-800 underline hover:text-emerald-950"
                >
                  Own {apex}? Claim &amp; Sponsor →
                </Link>
              )}
              <Link
                href={`/developers?domain=${encodeURIComponent(domain.hostname)}`}
                className="text-zinc-600 underline hover:text-zinc-900"
              >
                &lt;/&gt; Embed this thread
              </Link>
            </div>
          </div>
          {threadDegraded && (
            <p className="mb-3 rounded border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900">
              Comments are temporarily unavailable due to a brief database hiccup. Please refresh in a moment.
            </p>
          )}
          <CommentThreadClient
            nodes={tree}
            context={{ mode: "domain", hostname: domain.hostname, ...(pageUrl ? { pageUrl } : {}) }}
            visualStyle="hn"
          />
        </div>
        <div className="min-w-0 bg-white px-3 py-3 sm:px-4 sm:py-4">
          <CommentForm
            context={{ mode: "domain", hostname: domain.hostname, ...(pageUrl ? { pageUrl } : {}) }}
            parentId={parentId}
            visualStyle="hn"
          />
        </div>
      </div>
    </AppShell>
  );
}
