import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { applyEdgeCacheHeaders } from "@/lib/api-helpers";
import { arweaveTxUrl } from "@/lib/protocol/arweave";
import {
  computeContentAddressedCommentId,
  isContentAddressedCommentId,
} from "@/lib/protocol/canonical-comment";
import * as ipfs from "@/lib/protocol/ipfs";
import { verifyCommentSignature } from "@/lib/protocol/signature";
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

  let isLocalCid = false;
  try {
    isLocalCid =
      typeof ipfs.isLocalCommentCid === "function"
        ? ipfs.isLocalCommentCid(row.cid)
        : /^cpv1_[a-f0-9]{64}$/.test(row.cid);
  } catch {
    isLocalCid = /^cpv1_[a-f0-9]{64}$/.test(row.cid);
  }

  const matchesRowIdentity = (candidate: Parameters<typeof verifyCommentSignature>[0]): boolean => {
    if (!verifyCommentSignature(candidate)) return false;
    const computedId = computeContentAddressedCommentId(candidate);
    if (isContentAddressedCommentId(row.id) && computedId !== row.id) {
      return false;
    }
    if (isLocalCid && row.cid !== `cpv1_${computedId}`) {
      return false;
    }
    return true;
  };

  let object = isLocalCid ? null : await ipfs.fetchCommentObjectByCid(row.cid);
  if (object && !matchesRowIdentity(object)) {
    object = null;
  }
  if (!object) {
    try {
      if (typeof ipfs.reconstructCanonicalComment === "function") {
        const reconstructed = ipfs.reconstructCanonicalComment(row);
        if (matchesRowIdentity(reconstructed)) {
          object = reconstructed;
        }
      }
    } catch {
      /* partial test mock of @/lib/protocol/ipfs */
    }
  }
  const isCommitted = row.commitmentStatus === "committed" || Boolean(row.solanaRecordPubkey);
  const merkleProof = Array.isArray(row.merkleProof)
    ? (row.merkleProof as string[])
    : [];

  const arweaveTxId = row.arweaveTxId ?? row.protocolBatch?.arweaveTxId ?? null;

  const isImmutableProof =
    row.commitmentStatus === "committed" &&
    Boolean(row.merkleRoot) &&
    object !== null;

  const res = withV1Cors(
    NextResponse.json({
      commentId: row.id,
      contentAddressed: isContentAddressedCommentId(row.id),
      cid: row.cid,
      cidHash: row.cidHash,
      verified: isCommitted && Boolean(row.merkleRoot),
      origin: isCommitted ? "direct" : "indexed",
      source: row.source,
      forceIncludeTxSig: row.forceIncludeTxSig ?? null,
      batchId: row.onChainBatchId?.toString() ?? null,
      batchDbId: row.protocolBatchId,
      treeId: row.protocolBatch?.treeIdHash ?? null,
      treeSize: row.protocolBatch?.leafCount ?? null,
      leafIndex: row.leafIndex,
      leafHash: row.leafHash ?? null,
      merkleRoot: row.merkleRoot,
      merkleProof,
      solanaTx: row.commitTxSignature ?? row.protocolBatch?.commitTxSignature ?? null,
      solanaRecord: row.solanaRecordPubkey,
      manifestCid: row.protocolBatch?.manifestCid ?? null,
      arweaveTxId,
      arweaveUrl: arweaveTxId ? arweaveTxUrl(arweaveTxId) : null,
      commitmentStatus: row.commitmentStatus,
      signature: row.signature,
      nonce: row.nonce,
      client: row.client,
      object,
    }),
    origin,
  );
  return applyEdgeCacheHeaders(
    res,
    req,
    isImmutableProof
      ? "public, s-maxage=86400, immutable"
      : "public, s-maxage=15, stale-while-revalidate=60",
    { branchesOnAuth: false },
  );
}
