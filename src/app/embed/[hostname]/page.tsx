import { notFound } from "next/navigation";
import { PoolStrip } from "@/components/pool-strip";
import { CommentThreadClient } from "@/components/comment-thread-client";
import { CommentForm } from "@/components/comment-form";
import { prisma } from "@/lib/prisma";
import { buildCommentTree } from "@/lib/comments";

export const dynamic = "force-dynamic";

export default async function EmbedThreadPage({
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
    <div className="min-h-full bg-transparent px-2 py-3">
      <div className="mx-auto max-w-lg space-y-4">
        <PoolStrip hostname={domain.hostname} pool={domain.pool} />
        <CommentThreadClient
          nodes={tree}
          context={{ mode: "domain", hostname: domain.hostname }}
        />
        <CommentForm
          context={{ mode: "domain", hostname: domain.hostname }}
          parentId={parentId}
        />
      </div>
    </div>
  );
}
