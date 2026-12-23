import { createHash } from "node:crypto";
import {
  buildRfc6962MerkleTree,
  getRfc6962MerkleProof,
  rfc6962LeafHashJson,
  verifyRfc6962MerkleProof,
} from "@ftdp/da-anchor";

export type CommentLeafMeta = {
  id: string;
  appId: string;
  targetHash: string;
  cidHash: string;
  author: string;
};

/** RFC 6962 domain-separated leaf hash: SHA-256(0x00 || JSON.stringify({ id, appId, targetHash, cidHash, author })). */
export function leafHashForComment(meta: CommentLeafMeta): Buffer {
  return rfc6962LeafHashJson({
    id: meta.id,
    appId: meta.appId,
    targetHash: meta.targetHash,
    cidHash: meta.cidHash,
    author: meta.author,
  });
}

/** Builds Merkle tree layers (bottom-up). Odd leaf count duplicates the last node. */
export function buildMerkleTree(leaves: Buffer[]): {
  root: Buffer;
  layers: Buffer[][];
} {
  const { root, layers } = buildRfc6962MerkleTree(leaves);
  return { root, layers };
}

export function merkleProofForLeaf(layers: Buffer[][], leafIndex: number): string[] {
  return getRfc6962MerkleProof(layers, leafIndex);
}

export function verifyMerkleProof(
  leafHex: string,
  leafIndex: number,
  proof: string[],
  rootHex: string,
): boolean {
  if (
    !Number.isSafeInteger(leafIndex) ||
    leafIndex < 0 ||
    !Array.isArray(proof) ||
    proof.length > 64
  ) {
    return false;
  }
  return verifyRfc6962MerkleProof(leafHex, leafIndex, proof, rootHex);
}

const MAX_PG_SIGNED_BIGINT = (BigInt(1) << BigInt(63)) - BigInt(1);

export function batchIdFromCommentIds(commentIds: string[]): bigint {
  const digest = createHash("sha256")
    .update([...commentIds].sort().join(","))
    .digest();
  // Mask to 63-bit non-negative value so it always fits Postgres signed int8.
  return digest.readBigUInt64LE(0) & MAX_PG_SIGNED_BIGINT;
}
