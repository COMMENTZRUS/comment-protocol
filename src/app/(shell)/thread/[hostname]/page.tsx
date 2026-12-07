import { notFound } from "next/navigation";
import { SiteHeader } from "@/components/site-header";
import { NavPills } from "@/components/nav-pills";
import { HowItWorks } from "@/components/how-it-works";
import { AppShell } from "@/components/app-shell";
import { PrizePoolPanel } from "@/components/prize-pool-panel";
import { CommentThreadClient } from "@/components/comment-thread-client";
import { CommentForm } from "@/components/comment-form";
import { prisma } from "@/lib/prisma";
import { buildUnifiedDomainCommentTree } from "@/lib/comments";
import { normalizePageUrl } from "@/lib/page-url";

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

export default async function ThreadPage({
  params,
  searchParams,
}: {
  params: Promise<{ hostname: string }>;
  searchParams: Promise<{ reply?: string; url?: string }>;
}) {
  const { hostname: raw } = await params;
  const sp = await searchParams;
  const hostname = decodeURIComponent(raw).toLowerCase();
  const replyId = typeof sp.reply === "string" && sp.reply.length > 0 ? sp.reply : null;
  const pageUrl = normalizePageUrl(sp.url);

  const domain = await prisma.domain.findUnique({
    where: { hostname },
    include: { pool: true },
  });
  if (!domain) notFound();

  const apex = hostname.replace(/^www\./, "");
  const [rows, rawProtocolComments] = await Promise.all([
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
            memberCount: domain.pool?.memberCount ?? 0,
            commentCount: Math.max(
              domain.pool?.commentCount ?? 0,
              rows.length + protocolComments.length
            ),
          }}
        />
        <div className="min-w-0 border-b-2 border-zinc-900 bg-white px-3 py-3 sm:px-4 sm:py-4">
          <h2 className="mb-3 text-xs font-bold uppercase tracking-wider text-zinc-600">
            Discussion
          </h2>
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
