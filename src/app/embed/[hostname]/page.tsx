import { PoolStrip } from "@/components/pool-strip";
import { DomainSponsorBanner } from "@/components/domain-sponsor-banner";
import { EmbedDomainShell } from "@/components/embed-readonly-thread";
import { findDomainAndPoolByApex, loadDomainThreadData } from "@/lib/api-helpers";
import { formatMicroUsdc } from "@/lib/format";
import { cleanHostParam } from "@/lib/hostname";

export const revalidate = 30;
export const dynamicParams = true;

export default async function EmbedThreadPage({
  params,
}: {
  params: Promise<{ hostname: string }>;
}) {
  const { hostname: raw } = await params;
  const apex = cleanHostParam(raw);

  if (!apex) {
    return <EmbedDomainShell status="invalid" />;
  }

  let domain: Awaited<ReturnType<typeof findDomainAndPoolByApex>>["domain"] = null;
  let prizePool: Awaited<ReturnType<typeof findDomainAndPoolByApex>>["prizePool"] = null;
  let dbUnavailable = false;
  let dbError: unknown = null;
  try {
    const found = await findDomainAndPoolByApex(apex);
    domain = found.domain;
    prizePool = found.prizePool;
  } catch (e) {
    console.error("[EmbedThreadPage] Failed to load domain/pool:", e);
    dbUnavailable = true;
    dbError = e;
  }

  if (dbUnavailable) {
    // M-16: Throw on transient DB failure so Vercel ISR serves stale-while-revalidate
    // content instead of caching a 200 error shell for 30s.
    throw dbError instanceof Error
      ? dbError
      : new Error("Database temporarily unavailable for embed thread");
  }

  if (!domain) {
    return <EmbedDomainShell status="not_found" apex={apex} />;
  }

  let rows: Awaited<ReturnType<typeof loadDomainThreadData>>["rows"] = [];
  let protocolComments: Awaited<ReturnType<typeof loadDomainThreadData>>["protocolComments"] = [];
  let sponsor: Awaited<ReturnType<typeof loadDomainThreadData>>["sponsor"] = null;
  let tree: Awaited<ReturnType<typeof loadDomainThreadData>>["tree"] = [];
  let threadDegraded = false;

  try {
    const loaded = await loadDomainThreadData(domain.id, domain.hostname, {
      pageUrl: null,
      replyId: null,
    });
    rows = loaded.rows;
    protocolComments = loaded.protocolComments;
    sponsor = loaded.sponsor;
    tree = loaded.tree;
  } catch (e) {
    console.error("[EmbedThreadPage] Failed to load thread data:", e);
    threadDegraded = true;
  }

  const totalPoolMicro = prizePool
    ? prizePool.solanaBalanceMicroUsdc + prizePool.ethBalanceMicroUsdc
    : BigInt(0);
  const dailyMicro = prizePool
    ? (totalPoolMicro * BigInt(prizePool.dailyDistributionBps)) / BigInt(10000)
    : BigInt(0);
  const totalComments = Math.max(
    domain.pool?.commentCount ?? 0,
    rows.length + protocolComments.length,
  );

  const poolStrip =
    totalPoolMicro === BigInt(0) && domain.pool && domain.pool.prizePoolCents > 0 ? (
      <PoolStrip hostname={domain.hostname} pool={domain.pool} embedded />
    ) : null;

  const sponsorBanner = sponsor ? (
    <DomainSponsorBanner
      compact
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
  ) : null;

  return (
    <EmbedDomainShell
      status="ready"
      apex={apex}
      hostname={domain.hostname}
      totalComments={totalComments}
      poolFormatted={formatMicroUsdc(totalPoolMicro, { subCentMode: "lessThanCent" })}
      dailyFormatted={
        dailyMicro > BigInt(0)
          ? formatMicroUsdc(dailyMicro, { subCentMode: "lessThanCent" })
          : null
      }
      threadDegraded={threadDegraded}
      nodes={tree}
      poolStrip={poolStrip}
      sponsorBanner={sponsorBanner}
    />
  );
}
