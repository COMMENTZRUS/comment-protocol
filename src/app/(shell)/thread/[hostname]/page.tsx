import { notFound } from "next/navigation";
import { SiteHeader } from "@/components/site-header";
import { NavPills } from "@/components/nav-pills";
import { HowItWorks } from "@/components/how-it-works";
import { AppShell } from "@/components/app-shell";
import { PrizePoolPanel } from "@/components/prize-pool-panel";
import { CommentThreadClient } from "@/components/comment-thread-client";
import { CommentForm } from "@/components/comment-form";
import { prisma } from "@/lib/prisma";
import { buildCommentTree } from "@/lib/comments";
import { normalizePageUrl } from "@/lib/page-url";

export const dynamic = "force-dynamic";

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
  const [rows, extensionComments] = await Promise.all([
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
      include: { user: { select: { username: true } } },
      orderBy: { createdAt: "desc" },
      take: 30,
    }),
  ]);
  const tree = buildCommentTree(rows);

  const parentId =
    replyId && rows.some((r) => r.id === replyId) ? replyId : null;

  return (
    <AppShell>
      <SiteHeader />
      <NavPills active="domains" />
      <HowItWorks />
      <div className="card !bg-white !p-0 overflow-hidden">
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
              rows.length + extensionComments.length
            ),
          }}
        />
        <div className="border-b-2 border-zinc-900 bg-[#f6f6ef] px-4 py-4">
          <h2 className="mb-3 text-xs font-bold uppercase tracking-wider text-zinc-600">
            Discussion
          </h2>
          <CommentThreadClient
            nodes={tree}
            context={{ mode: "domain", hostname: domain.hostname, ...(pageUrl ? { pageUrl } : {}) }}
            visualStyle="hn"
          />
        </div>
        <div className="bg-[#f6f6ef] px-4 py-4">
          <CommentForm
            context={{ mode: "domain", hostname: domain.hostname, ...(pageUrl ? { pageUrl } : {}) }}
            parentId={parentId}
            visualStyle="hn"
          />
        </div>
        {extensionComments.length > 0 && (
          <div className="border-t-2 border-zinc-900 bg-white px-4 py-4">
            <h2 className="mb-3 text-xs font-bold uppercase tracking-wider text-zinc-600">
              Browser Extension Comments on {domain.hostname} ({extensionComments.length})
            </h2>
            <ul className="space-y-2.5">
              {extensionComments.map((c) => {
                const label = c.user?.username
                  ? `@${c.user.username}`
                  : `${c.authorWallet.slice(0, 4)}…${c.authorWallet.slice(-4)}`;
                return (
                  <li
                    key={c.id}
                    className="rounded border border-zinc-300 bg-[#f6f6ef] px-3 py-2 text-xs text-zinc-900"
                  >
                    <div className="mb-1 flex flex-wrap items-center justify-between gap-2 text-[11px] text-zinc-600">
                      <span className="font-bold text-zinc-900">{label}</span>
                      <span className="truncate font-mono text-[10px] text-zinc-500">
                        {c.targetId}
                      </span>
                      <span className="font-mono font-bold text-amber-800">
                        ▲ {c.score}
                      </span>
                    </div>
                    <p className="whitespace-pre-wrap text-sm text-zinc-900">{c.body}</p>
                  </li>
                );
              })}
            </ul>
          </div>
        )}
      </div>
    </AppShell>
  );
}
