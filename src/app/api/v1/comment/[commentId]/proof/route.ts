import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { fetchCommentObjectByCid } from "@/lib/protocol/ipfs";
import { v1CorsHeaders, v1CorsPreflight, withV1Cors } from "@/lib/protocol/cors";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";

export async function OPTIONS(req: NextRequest) {
  return v1CorsPreflight(req);
}

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ commentId: string }> },
) {
  const origin = req.headers.get("origin");
  const rl = await checkRateLimit(`v1:comment:proof:${getClientIp(req)}`, 60, 60);
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds, v1CorsHeaders(origin));
  }

  const { commentId } = await context.params;

  const row = await prisma.protocolComment.findUnique({
    where: { id: commentId },
    include: { protocolBatch: true },
  });

  if (!row || row.hidden) {
    return withV1Cors(NextResponse.json({ error: "Not found" }, { status: 404 }), origin);
  }

  const object = await fetchCommentObjectByCid(row.cid);
  const isCommitted = row.commitmentStatus === "committed" || Boolean(row.solanaRecordPubkey);
  const merkleProof = Array.isArray(row.merkleProof)
    ? (row.merkleProof as string[])
    : [];

  return withV1Cors(
    NextResponse.json({
      commentId: row.id,
      cid: row.cid,
      verified: isCommitted && Boolean(row.merkleRoot),
      origin: isCommitted ? "direct" : "indexed",
      batchId: row.onChainBatchId?.toString() ?? null,
      batchDbId: row.protocolBatchId,
      treeId: row.protocolBatch?.treeIdHash ?? null,
      leafIndex: row.leafIndex,
      leafHash: row.leafHash ?? row.cidHash,
      merkleRoot: row.merkleRoot,
      merkleProof,
      solanaTx: row.commitTxSignature ?? row.protocolBatch?.commitTxSignature ?? null,
      solanaRecord: row.solanaRecordPubkey,
      manifestCid: row.protocolBatch?.manifestCid ?? null,
      commitmentStatus: row.commitmentStatus,
      object,
    }),
    origin,
  );
}
