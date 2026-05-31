import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { fetchCommentObjectByCid } from "@/lib/protocol/ipfs";
import { withV1Cors, v1CorsHeaders } from "@/lib/protocol/cors";

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: v1CorsHeaders(null) });
}

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ commentId: string }> },
) {
  const origin = req.headers.get("origin");
  const { commentId } = await context.params;

  const row = await prisma.protocolComment.findUnique({ where: { id: commentId } });
  if (!row) {
    return withV1Cors(NextResponse.json({ error: "Not found" }, { status: 404 }), origin);
  }

  const object = await fetchCommentObjectByCid(row.cid);
  const isDirect = row.commitmentStatus === "committed" || row.solanaRecordPubkey;

  return withV1Cors(
    NextResponse.json({
      commentId: row.id,
      origin: isDirect ? "direct" : "indexed",
      batch_id: null,
      tree_id: null,
      leaf_index: null,
      leaf_hash: row.cidHash,
      merkle_root: null,
      proof: [],
      solana_tx: row.commitTxSignature,
      solana_record: row.solanaRecordPubkey,
      manifest_cid: null,
      commitmentStatus: row.commitmentStatus,
      cid: row.cid,
      object,
    }),
    origin,
  );
}
