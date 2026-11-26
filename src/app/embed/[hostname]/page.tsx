import { notFound } from "next/navigation";
import { PoolStrip } from "@/components/pool-strip";
import { CommentThreadClient } from "@/components/comment-thread-client";
import { CommentForm } from "@/components/comment-form";
import { prisma } from "@/lib/prisma";
import { buildCommentTree } from "@/lib/comments";
import { normalizePageUrl } from "@/lib/page-url";

export const dynamic = "force-dynamic";

export default async function EmbedThreadPage({
  params,
  searchParams,
}: {
  params: Promise<{ hostname: string }>;
  searchParams: Promise<{ reply?: string; url?: string }>;
}) {
  const { hostname: raw } = await params;
  const sp = await searchParams;
  let hostname: string;
  try {
    hostname = decodeURIComponent(raw).toLowerCase();
  } catch {
    notFound();
  }
  const replyId = typeof sp.reply === "string" && sp.reply.length > 0 ? sp.reply : null;
  const pageUrl = normalizePageUrl(sp.url);

  const domain = await prisma.domain.findUnique({
    where: { hostname },
    include: { pool: true },
  });
  if (!domain) notFound();

  const rows = await prisma.comment.findMany({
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
  });
  const tree = buildCommentTree(rows);
  const parentId =
    replyId && rows.some((r) => r.id === replyId) ? replyId : null;

  return (
    <div className="min-h-full bg-transparent px-2 py-3">
      <div className="mx-auto max-w-lg">
        <div className="card !bg-white !p-0 overflow-hidden border-2 border-zinc-900 shadow-[4px_4px_0_0_rgba(0,0,0,0.12)]">
          <PoolStrip hostname={domain.hostname} pool={domain.pool} embedded />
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
        </div>
      </div>
    </div>
  );
}
