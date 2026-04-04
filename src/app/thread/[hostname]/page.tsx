import { notFound } from "next/navigation";
import { SiteHeader } from "@/components/site-header";
import { NavPills } from "@/components/nav-pills";
import { HowItWorks } from "@/components/how-it-works";
import { PoolStrip } from "@/components/pool-strip";
import { CommentThreadClient } from "@/components/comment-thread-client";
import { CommentForm } from "@/components/comment-form";
import { prisma } from "@/lib/prisma";
import { buildCommentTree } from "@/lib/comments";

export const dynamic = "force-dynamic";

export default async function ThreadPage({
  params,
  searchParams,
}: {
  params: Promise<{ hostname: string }>;
  searchParams: Promise<{ reply?: string }>;
}) {
  const { hostname: raw } = await params;
  const sp = await searchParams;
  const hostname = decodeURIComponent(raw).toLowerCase();
  const replyId = typeof sp.reply === "string" && sp.reply.length > 0 ? sp.reply : null;

  const domain = await prisma.domain.findUnique({
    where: { hostname },
    include: { pool: true },
  });
  if (!domain) notFound();

  const rows = await prisma.comment.findMany({
    where: { domainId: domain.id, mapPlaceId: null, starObjectId: null },
    include: { user: true },
    orderBy: { createdAt: "asc" },
  });
  const tree = buildCommentTree(rows);

  const parentId =
    replyId && rows.some((r) => r.id === replyId) ? replyId : null;

  return (
    <div className="flex min-h-full flex-col">
      <SiteHeader />
      <main className="mx-auto flex w-full max-w-3xl flex-1 flex-col gap-6 px-4 py-8">
        <NavPills active="domains" />
        <HowItWorks />
        <PoolStrip hostname={domain.hostname} pool={domain.pool} />
        <section className="space-y-4">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-white/60">
            Discussion
          </h2>
          <CommentThreadClient
            nodes={tree}
            context={{ mode: "domain", hostname: domain.hostname }}
          />
        </section>
        <CommentForm
          context={{ mode: "domain", hostname: domain.hostname }}
          parentId={parentId}
        />
      </main>
    </div>
  );
}
