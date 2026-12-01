import { createHash, timingSafeEqual } from "node:crypto";

const LEAF_DOMAIN_PREFIX = Buffer.from([0x00]);
const NODE_DOMAIN_PREFIX = Buffer.from([0x01]);
const HEX_32_RE = /^[a-fA-F0-9]{64}$/;

export type CommentLeafMeta = {
  id: string;
  appId: string;
  targetHash: string;
  cidHash: string;
  author: string;
};

/** RFC 6962 domain-separated leaf hash: SHA-256(0x00 || payload). */
export function leafHashForComment(meta: CommentLeafMeta): Buffer {
  return createHash("sha256")
    .update(LEAF_DOMAIN_PREFIX)
    .update(JSON.stringify(meta), "utf8")
    .digest();
}

/** RFC 6962 domain-separated internal node hash: SHA-256(0x01 || left || right). */
function hashPair(left: Buffer, right: Buffer): Buffer {
  return createHash("sha256")
    .update(NODE_DOMAIN_PREFIX)
    .update(left)
    .update(right)
    .digest();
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
  if (!Number.isInteger(leafIndex) || leafIndex < 0 || layers.length === 0 || leafIndex >= layers[0].length) {
    throw new Error("Invalid leafIndex");
  }
  const proof: string[] = [];
  let idx = leafIndex;
  for (let level = 0; level < layers.length - 1; level++) {
    const layer = layers[level];
    const siblingIdx = idx % 2 === 0 ? idx + 1 : idx - 1;
    const sibling = siblingIdx >= 0 && siblingIdx < layer.length ? layer[siblingIdx] : layer[idx];
    proof.push(sibling.toString("hex"));
    idx = Math.floor(idx / 2);
  }
  return proof;
}

export function verifyMerkleProof(
  leafHex: string,
  leafIndex: number,
  proof: string[],
  rootHex: string,
): boolean {
  if (
    !HEX_32_RE.test(leafHex) ||
    !HEX_32_RE.test(rootHex) ||
    !Number.isInteger(leafIndex) ||
    leafIndex < 0
  ) {
    return false;
  }

  let computed: Buffer = Buffer.from(leafHex, "hex");
  let idx = leafIndex;
  for (const siblingHex of proof) {
    if (typeof siblingHex !== "string" || !HEX_32_RE.test(siblingHex)) {
      return false;
    }
    const sibling = Buffer.from(siblingHex, "hex");
    computed = idx % 2 === 0 ? hashPair(computed, sibling) : hashPair(sibling, computed);
    idx = Math.floor(idx / 2);
  }

  if (idx !== 0) return false;
  const expectedRoot = Buffer.from(rootHex, "hex");
  return timingSafeEqual(computed, expectedRoot);
}

const MAX_PG_SIGNED_BIGINT = (BigInt(1) << BigInt(63)) - BigInt(1);

export function batchIdFromCommentIds(commentIds: string[]): bigint {
  const digest = createHash("sha256")
    .update([...commentIds].sort().join(","))
    .digest();
  // Mask to 63-bit non-negative value so it always fits Postgres signed int8.
  return digest.readBigUInt64LE(0) & MAX_PG_SIGNED_BIGINT;
}
