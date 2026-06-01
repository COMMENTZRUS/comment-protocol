import { createHash } from "node:crypto";

export type CommentLeafMeta = {
  id: string;
  appId: string;
  targetHash: string;
  cidHash: string;
  author: string;
};

export function leafHashForComment(meta: CommentLeafMeta): Buffer {
  return createHash("sha256").update(JSON.stringify(meta)).digest();
}

function hashPair(left: Buffer, right: Buffer): Buffer {
  return createHash("sha256").update(Buffer.concat([left, right])).digest();
}

/** Builds Merkle tree layers (bottom-up). Odd leaf count duplicates the last node. */
export function buildMerkleTree(leaves: Buffer[]): {
  root: Buffer;
  layers: Buffer[][];
} {
  if (leaves.length === 0) {
    throw new Error("Cannot build Merkle tree with zero leaves");
  }
  const layers: Buffer[][] = [leaves.map((l) => Buffer.from(l))];
  while (layers[layers.length - 1].length > 1) {
    const prev = layers[layers.length - 1];
    const next: Buffer[] = [];
    for (let i = 0; i < prev.length; i += 2) {
      const left = prev[i];
      const right = i + 1 < prev.length ? prev[i + 1] : prev[i];
      next.push(hashPair(left, right));
    }
    layers.push(next);
  }
  return { root: layers[layers.length - 1][0], layers };
}

export function merkleProofForLeaf(layers: Buffer[][], leafIndex: number): string[] {
  const proof: string[] = [];
  let idx = leafIndex;
  for (let level = 0; level < layers.length - 1; level++) {
    const layer = layers[level];
    const siblingIdx = idx % 2 === 0 ? idx + 1 : idx - 1;
    if (siblingIdx >= 0 && siblingIdx < layer.length) {
      proof.push(layer[siblingIdx].toString("hex"));
    }
    idx = Math.floor(idx / 2);
  }
  return proof;
}

export function batchIdFromCommentIds(commentIds: string[]): bigint {
  const digest = createHash("sha256")
    .update([...commentIds].sort().join(","))
    .digest();
  return digest.readBigUInt64LE(0);
}
