import { PoolStrip } from "@/components/pool-strip";
import { DomainSponsorBanner } from "@/components/domain-sponsor-banner";
import { CommentThreadClient } from "@/components/comment-thread-client";
import { CommentForm } from "@/components/comment-form";
import { EmbedHeightReporter } from "@/components/embed-height-reporter";
import { prisma } from "@/lib/prisma";
import { buildUnifiedDomainCommentTree } from "@/lib/comments";
import { normalizePageUrl } from "@/lib/page-url";
import { normalizeHostnameInput } from "@/lib/hostname";

export const dynamic = "force-dynamic";

function targetUrlMatchesHost(targetId: string, apex: string): boolean {
  try {
    const u = new URL(targetId);
    const h = u.hostname.toLowerCase().replace(/^www\./, "");
    return h === apex || h.endsWith(`.${apex}`);
  } catch {
    return false;
  }
}

function formatUsdc(micro: bigint): string {
  const num = Number(micro) / 1_000_000;
  if (!Number.isFinite(num) || num <= 0) return "$0.00";
  if (num < 0.01) return "<$0.01";
  return `$${num.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

export default async function EmbedThreadPage({
  params,
  searchParams,
}: {
  params: Promise<{ hostname: string }>;
  searchParams: Promise<{
    reply?: string;
    url?: string;
    theme?: string;
    embedId?: string;
  }>;
}) {
  const { hostname: raw } = await params;
  const sp = await searchParams;
  const decoded = decodeURIComponent(raw).toLowerCase().trim();
  const normalized = normalizeHostnameInput(decoded) ?? decoded;
  const apex = normalized.replace(/^www\./, "");
  const candidates = Array.from(new Set([normalized, apex, `www.${apex}`]));
  const replyId =
    typeof sp.reply === "string" && sp.reply.length > 0 ? sp.reply : null;
  const pageUrl = normalizePageUrl(sp.url);
  const dark = sp.theme === "dark";
  const embedId = typeof sp.embedId === "string" ? sp.embedId : "";

  const [domain, prizePool] = await Promise.all([
    prisma.domain.findFirst({
      where: { hostname: { in: candidates } },
      include: { pool: true },
      orderBy: { createdAt: "asc" },
    }),
    prisma.prizePool.findFirst({
      where: {
        topicType: "domain",
        topicKey: { in: candidates },
      },
      orderBy: [
        { solanaBalanceMicroUsdc: "desc" },
        { ethBalanceMicroUsdc: "desc" },
      ],
    }),
  ]);

  if (!domain) {
    const createHref = `https://www.commentprotocol.com/?domain=${encodeURIComponent(apex)}`;
    return (
      <div
        className={`min-h-full px-2 py-3 ${
          dark ? "bg-zinc-950 text-zinc-100" : "bg-transparent text-zinc-900"
        }`}
      >
        <EmbedHeightReporter embedId={embedId} />
        <div className="mx-auto max-w-2xl">
          <div
            className={`overflow-hidden rounded border-2 ${
              dark
                ? "border-zinc-700 bg-zinc-900 text-zinc-100"
                : "border-zinc-900 bg-white text-zinc-900 shadow-[4px_4px_0_0_rgba(0,0,0,0.12)]"
            }`}
          >
            <div className="px-4 py-5 text-center space-y-2.5">
              <div className="font-mono text-sm font-black">{apex}</div>
              <p
                className={`text-xs ${
                  dark ? "text-zinc-400" : "text-zinc-600"
                }`}
              >
                No Comment Protocol thread has been opened for{" "}
                <strong>{apex}</strong> yet. Start the discussion or claim this
                domain to sponsor its USDC prize pool.
              </p>
              <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                <a
                  href={createHref}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="rounded border-2 border-zinc-900 bg-amber-300 px-3 py-1.5 text-xs font-bold text-zinc-900 hover:bg-amber-200"
                >
                  Open Thread on Comment Protocol ↗
                </a>
                <a
                  href={`https://www.commentprotocol.com/sponsors?domain=${encodeURIComponent(apex)}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={`rounded border px-3 py-1.5 text-xs font-semibold ${
                    dark
                      ? "border-zinc-600 text-zinc-200 hover:bg-zinc-800"
                      : "border-zinc-400 text-zinc-800 hover:bg-zinc-100"
                  }`}
                >
                  Claim as Domain Sponsor
                </a>
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  }

  const [rows, rawProtocolComments, sponsor] = await Promise.all([
    prisma.comment.findMany({
      where: {
        domainId: domain.id,
        ...(pageUrl ? { pageUrl } : {}),
        mapPlaceId: null,
        starObjectId: null,
        kalshiMarketId: null,
        chainTransactionId: null,
      },
      include: { user: true },
      orderBy: { createdAt: "asc" },
    }),
    prisma.protocolComment.findMany({
      where: {
        hidden: false,
        targetType: "url",
        targetId: { contains: apex, mode: "insensitive" },
      },
      include: {
        user: {
          select: {
            id: true,
            username: true,
            humanityTier: true,
            protocolReputationScore: true,
          },
        },
      },
      orderBy: { createdAt: "asc" },
      take: 100,
    }),
    prisma.domainSponsor.findFirst({
      where: {
        verified: true,
        OR: [{ domainId: domain.id }, { hostname: apex }],
      },
    }),
  ]);

  const protocolComments = rawProtocolComments.filter((c) =>
    targetUrlMatchesHost(c.targetId, apex)
  );
  const tree = buildUnifiedDomainCommentTree(rows, protocolComments);
  const parentId =
    replyId &&
    (rows.some((r) => r.id === replyId) ||
      protocolComments.some((c) => c.id === replyId))
      ? replyId
      : null;

  const totalPoolMicro = prizePool
    ? prizePool.solanaBalanceMicroUsdc + prizePool.ethBalanceMicroUsdc
    : BigInt(0);
  const dailyMicro = prizePool
    ? (totalPoolMicro * BigInt(prizePool.dailyDistributionBps)) / BigInt(10000)
    : BigInt(0);
  const totalComments = Math.max(
    domain.pool?.commentCount ?? 0,
    rows.length + protocolComments.length
  );

  return (
    <div
      className={`min-h-full px-2 py-2.5 ${
        dark ? "bg-zinc-950 text-zinc-100" : "bg-transparent text-zinc-900"
      }`}
    >
      <EmbedHeightReporter embedId={embedId} />
      <div className="mx-auto max-w-2xl">
        <div
          className={`overflow-hidden rounded border-2 ${
            dark
              ? "border-zinc-700 bg-zinc-900 text-zinc-100"
              : "border-zinc-900 bg-white text-zinc-900 shadow-[4px_4px_0_0_rgba(0,0,0,0.12)]"
          }`}
        >
          {/* Compact header bar with live USDC pool */}
          <div
            className={`flex flex-wrap items-center justify-between gap-2 border-b-2 px-3.5 py-2.5 ${
              dark
                ? "border-zinc-700 bg-zinc-950 text-zinc-100"
                : "border-zinc-900 bg-zinc-900 text-white"
            }`}
          >
            <div className="flex flex-wrap items-center gap-2 min-w-0">
              <span className="font-mono text-xs sm:text-sm font-black truncate">
                {domain.hostname}
              </span>
              <span className="rounded bg-white/15 px-1.5 py-0.5 text-[10px] font-bold">
                {totalComments} {totalComments === 1 ? "comment" : "comments"}
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <span className="rounded border border-emerald-400/50 bg-emerald-950/90 px-2 py-0.5 text-[11px] font-bold text-emerald-300">
                Pool: {formatUsdc(totalPoolMicro)} USDC
                {dailyMicro > BigInt(0) && ` (${formatUsdc(dailyMicro)}/day)`}
              </span>
              <a
                href={`https://www.commentprotocol.com/thread/${encodeURIComponent(domain.hostname)}`}
                target="_blank"
                rel="noopener noreferrer"
                className="text-[11px] font-bold text-amber-300 underline hover:text-amber-200"
              >
                Full Thread ↗
              </a>
            </div>
          </div>

          {!dark && totalPoolMicro === BigInt(0) && domain.pool && domain.pool.prizePoolCents > 0 && (
            <PoolStrip hostname={domain.hostname} pool={domain.pool} embedded />
          )}

          {sponsor && (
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
          )}

          <div
            className={`border-b-2 px-3.5 py-3.5 ${
              dark
                ? "border-zinc-700 bg-zinc-900 text-zinc-100 [&_*]:!text-zinc-100"
                : "border-zinc-900 bg-[#f6f6ef]"
            }`}
          >
            <div className="mb-2.5 flex items-center justify-between gap-2">
              <h2
                className={`text-[11px] font-bold uppercase tracking-wider ${
                  dark ? "text-zinc-400" : "text-zinc-600"
                }`}
              >
                Discussion
              </h2>
              {pageUrl && (
                <span
                  className={`truncate max-w-[240px] font-mono text-[10px] ${
                    dark ? "text-zinc-400" : "text-zinc-500"
                  }`}
                  title={pageUrl}
                >
                  Page: {pageUrl}
                </span>
              )}
            </div>
            <CommentThreadClient
              nodes={tree}
              context={{
                mode: "domain",
                hostname: domain.hostname,
                ...(pageUrl ? { pageUrl } : {}),
              }}
              visualStyle="hn"
            />
          </div>

          <div
            className={`px-3.5 py-3.5 ${
              dark ? "bg-zinc-950/70 text-zinc-100" : "bg-white"
            }`}
          >
            <CommentForm
              context={{
                mode: "domain",
                hostname: domain.hostname,
                ...(pageUrl ? { pageUrl } : {}),
              }}
              parentId={parentId}
              visualStyle="hn"
            />
          </div>

          <div
            className={`flex flex-wrap items-center justify-between gap-2 border-t px-3.5 py-2 text-[11px] ${
              dark
                ? "border-zinc-800 bg-zinc-950 text-zinc-400"
                : "border-zinc-200 bg-zinc-50 text-zinc-600"
            }`}
          >
            <a
              href="https://www.commentprotocol.com"
              target="_blank"
              rel="noopener noreferrer"
              className="font-semibold hover:underline"
            >
              Powered by Comment Protocol
            </a>
            <div className="flex items-center gap-3">
              <a
                href={`https://www.commentprotocol.com/sponsors?domain=${encodeURIComponent(apex)}`}
                target="_blank"
                rel="noopener noreferrer"
                className="hover:underline"
              >
                Sponsor Pool
              </a>
              <a
                href={`https://www.commentprotocol.com/developers?domain=${encodeURIComponent(domain.hostname)}`}
                target="_blank"
                rel="noopener noreferrer"
                className="hover:underline"
              >
                Embed
              </a>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
