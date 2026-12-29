import { Prisma } from "@prisma/client";
import {
  SOLANA_MEMO_PROGRAM_ID,
  assertValidSolanaMemo,
  parseSolanaEd25519Keypair,
} from "@ftdp/da-anchor";
import {
  Keypair,
  PublicKey,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import { prisma } from "@/lib/prisma";
import {
  getPrivySolanaServerWallet,
  signAndSendSolanaTxViaPrivy,
} from "@/lib/privy-server-wallets";
import { prependPriorityFeeInstructions } from "@/lib/protocol/solana-priority-fee";
import { createSolanaConnection, redactRpcError } from "@/lib/protocol/rpc";
import { uploadJsonToArweave } from "@/lib/protocol/arweave";
import * as ipfs from "@/lib/protocol/ipfs";
import {
  leafHashForAction,
  type CanonicalActionV1,
} from "@/lib/protocol/canonical-action";
import {
  computeContentAddressedCommentId,
  isContentAddressedCommentId,
} from "@/lib/protocol/canonical-comment";
import type { CanonicalCommentV1 } from "@/lib/protocol/constants";
import {
  batchIdFromCommentIds,
  buildMerkleTree,
  leafHashForComment,
  merkleProofForLeaf,
  type CommentLeafMeta,
} from "@/lib/protocol/merkle";
import { sha256Hex } from "@/lib/protocol/target";

/** Canonical SPL Memo Program v2 on Solana Mainnet & Devnet (zero PDA rent, from @ftdp/da-anchor). */
export { SOLANA_MEMO_PROGRAM_ID };

const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

function loadFallbackCommitterKeypair(): Keypair | null {
  const raw = process.env.COMMITTER_KEYPAIR?.trim();
  if (!raw) return null;
  let der: Buffer | null = null;
  let secret: Buffer | null = null;
  try {
    const parsed = parseSolanaEd25519Keypair(raw);
    der = parsed.privateKey.export({ format: "der", type: "pkcs8" }) as Buffer;
    if (der.length !== 48 || !der.subarray(0, 16).equals(ED25519_PKCS8_PREFIX)) {
      return null;
    }
    secret = Buffer.concat([der.subarray(16, 48), parsed.pubkeyBytes]);
    return Keypair.fromSecretKey(new Uint8Array(secret));
  } catch {
    return null;
  } finally {
    der?.fill(0);
    secret?.fill(0);
  }
}

/** Shared SPL Memo v2 broadcaster (Privy Server Wallet or fallback keypair). Returns null if unconfigured. */
export async function anchorSolanaMemo(
  memoPayload: string,
): Promise<{ sig: string; slot: number } | null> {
  const memoBytes = assertValidSolanaMemo(memoPayload);
  const privyWallet = getPrivySolanaServerWallet();
  const fallbackKeypair = privyWallet ? null : loadFallbackCommitterKeypair();
  if (!privyWallet && !fallbackKeypair) {
    return null;
  }

  const signerPubkey = privyWallet
    ? new PublicKey(privyWallet.address)
    : fallbackKeypair!.publicKey;

  const { getForceIncludeInboxAddress } = await import("@/lib/protocol/force-include");
  const inboxPubkey = new PublicKey(getForceIncludeInboxAddress());
  const keys = [{ pubkey: signerPubkey, isSigner: true, isWritable: false }];
  if (!inboxPubkey.equals(signerPubkey)) {
    keys.push({ pubkey: inboxPubkey, isSigner: false, isWritable: false });
  }

  const memoIx = new TransactionInstruction({
    programId: new PublicKey(SOLANA_MEMO_PROGRAM_ID),
    keys,
    data: memoBytes,
  });

  const connection = createSolanaConnection("confirmed", 20_000);
  let sig: string;

  if (privyWallet) {
    const tx = new Transaction().add(memoIx);
    // SPL Memo v2 consumes ~400 CU/byte (~104k–109k CU for 250–270B JSON memos; up to ~200k CU near 500B).
    sig = await signAndSendSolanaTxViaPrivy(tx, connection, {
      computeUnitLimit: 200_000,
    });
  } else {
    const tx = new Transaction({
      feePayer: fallbackKeypair!.publicKey,
    }).add(memoIx);
    // L-V4-02: Estimate/prepend priority fees BEFORE fetching latest blockhash.
    await prependPriorityFeeInstructions(tx, {
      rpcUrl: connection.rpcEndpoint,
      feePayer: fallbackKeypair!.publicKey,
      computeUnitLimit: 200_000,
    });
    const { blockhash, lastValidBlockHeight } =
      await connection.getLatestBlockhash("confirmed");
    tx.recentBlockhash = blockhash;
    tx.lastValidBlockHeight = lastValidBlockHeight;
    tx.sign(fallbackKeypair!);
    sig = await connection.sendRawTransaction(tx.serialize(), {
      skipPreflight: false,
      preflightCommitment: "confirmed",
    });
    const conf = await connection.confirmTransaction(
      { signature: sig, blockhash, lastValidBlockHeight },
      "confirmed",
    );
    if (conf.value.err) {
      throw new Error(
        `Solana memo commit failed on-chain (${sig}): ${JSON.stringify(conf.value.err)}`,
      );
    }
  }

  let slot = 0;
  try {
    slot = await connection.getSlot("confirmed");
  } catch {
    slot = 0;
  }
  return { sig, slot };
}

function assertNonSyntheticInProd(cid: string, label: string): void {
  const allowSynthetic =
    process.env.PROTOCOL_IPFS_SYNTHETIC_FALLBACK === "true" ||
    process.env.PROTOCOL_IPFS_SYNTHETIC_FALLBACK === "1";
  if (process.env.NODE_ENV === "production" && !allowSynthetic && ipfs.isSyntheticCid(cid)) {
    throw new Error(`Refusing to anchor synthetic ${label} CID to Solana in production`);
  }
}

/**
 * Hard serialized JSON byte budget for each comment/action batch manifest (<= 1.5 MiB)
 * so every pinned manifest stays well below the 2 MiB Community Indexer & Verifier cap (H-1, M-15).
 */
export const MAX_BATCH_MANIFEST_BYTES = 1_500_000;
export const MAX_ACTION_BATCH_LEAVES = 1000;
const MANIFEST_ENVELOPE_OVERHEAD_BYTES = 1_024;
const LEAF_METADATA_OVERHEAD_BYTES = 768;
const ACTION_LEAF_METADATA_OVERHEAD_BYTES = 256;
const POST_ANCHOR_PERSIST_MAX_ATTEMPTS = 3;

async function withBoundedDbRetries<T>(
  label: string,
  fn: () => Promise<T>,
  maxAttempts = POST_ANCHOR_PERSIST_MAX_ATTEMPTS,
): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (attempt >= maxAttempts) break;
      const delayMs = 150 * attempt;
      console.warn(
        `[committer] ${label} failed (attempt ${attempt}/${maxAttempts}), retrying in ${delayMs}ms:`,
        redactRpcError(err),
      );
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  throw lastErr;
}

type PendingComment = {
  id: string;
  appId: string;
  targetType: string;
  targetId: string;
  targetHash: string;
  parentId: string | null;
  cidHash: string;
  authorWallet: string;
  cid: string;
  body: string;
  bodyFormat: string;
  signature: string;
  nonce: string;
  client: string;
  commentKind: string;
  agentDid: string | null;
  signedCreatedAt: string | null;
  canonicalExtrasJson?: string | null;
  arweaveTxId: string | null;
  createdAt: Date;
};

function matchesContentAddressedRowId(
  row: Pick<PendingComment, "id" | "cid">,
  candidate: Record<string, unknown>,
): boolean {
  if (!isContentAddressedCommentId(row.id)) {
    return true;
  }
  try {
    const computedId = computeContentAddressedCommentId(
      candidate as unknown as CanonicalCommentV1,
    );
    if (computedId !== row.id) {
      return false;
    }
    if (/^cpv1_[a-f0-9]{64}$/.test(row.cid) && row.cid !== `cpv1_${computedId}`) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function hydrateCanonicalComment(
  row: PendingComment,
  blobObj?: Record<string, unknown>,
): Record<string, unknown> {
  if (
    blobObj &&
    blobObj.protocol === "comment-protocol" &&
    blobObj.schema === "comment.v1" &&
    matchesContentAddressedRowId(row, blobObj)
  ) {
    return blobObj;
  }

  let reconstructed: Record<string, unknown> | null = null;
  try {
    if (typeof ipfs.reconstructCanonicalComment === "function") {
      reconstructed = ipfs.reconstructCanonicalComment(row) as unknown as Record<string, unknown>;
    }
  } catch {
    /* partial test mock of @/lib/protocol/ipfs */
  }
  if (!reconstructed) {
    reconstructed = {
      protocol: "comment-protocol",
      schema: "comment.v1",
      author: row.authorWallet,
      target: {
        type: row.targetType,
        id: row.targetId,
      },
      target_hash: row.targetHash,
      parent: row.parentId,
      body: row.body,
      body_format: row.bodyFormat,
      created_at: row.signedCreatedAt ?? row.createdAt.toISOString(),
      nonce: row.nonce,
      client: row.client,
      signature: row.signature,
      ...(row.commentKind && row.commentKind !== "human"
        ? { comment_kind: row.commentKind }
        : {}),
      ...(row.agentDid ? { agent_did: row.agentDid } : {}),
    };
  }

  if (!matchesContentAddressedRowId(row, reconstructed)) {
    throw new Error(
      `Content-addressed comment ID mismatch during batch hydration for ${row.id}`,
    );
  }
  return reconstructed;
}

function estimatePendingCommentLeafBytes(row: PendingComment): number {
  try {
    const commentObj =
      typeof ipfs.reconstructCanonicalComment === "function"
        ? ipfs.reconstructCanonicalComment(row)
        : null;
    if (commentObj) {
      return Buffer.byteLength(JSON.stringify(commentObj), "utf8") + LEAF_METADATA_OVERHEAD_BYTES;
    }
  } catch {
    /* fallback to conservative column byte estimate */
  }
  return (
    Buffer.byteLength(row.body, "utf8") +
    Buffer.byteLength(row.targetId, "utf8") +
    Buffer.byteLength(row.canonicalExtrasJson ?? "", "utf8") +
    LEAF_METADATA_OVERHEAD_BYTES +
    512
  );
}

/**
 * Splits a single app's pending comments into sub-batches constrained by BOTH
 * leaf count and serialized JSON byte budget (`<= MAX_BATCH_MANIFEST_BYTES`, 1.5 MiB)
 * so every batch manifest fits safely under the 2 MiB Indexer & Verifier cap (H-1).
 */
export function chunkCommentsByManifestByteBudget<T extends PendingComment>(
  rows: T[],
  maxBytes = MAX_BATCH_MANIFEST_BYTES,
  maxLeaves = 1000,
): T[][] {
  if (rows.length === 0) return [];
  const chunks: T[][] = [];
  let current: T[] = [];
  let currentBytes = MANIFEST_ENVELOPE_OVERHEAD_BYTES;

  for (const row of rows) {
    const leafBytes = estimatePendingCommentLeafBytes(row);
    if (
      current.length > 0 &&
      (current.length >= maxLeaves || currentBytes + leafBytes > maxBytes)
    ) {
      chunks.push(current);
      current = [];
      currentBytes = MANIFEST_ENVELOPE_OVERHEAD_BYTES;
    }
    current.push(row);
    currentBytes += leafBytes;
  }

  if (current.length > 0) {
    chunks.push(current);
  }
  return chunks;
}

export type CommitBatchResult = {
  appId: string;
  leafCount: number;
  status: "committed" | "indexed" | "failed";
  onChainBatchId?: string;
  merkleRoot?: string;
  manifestCid?: string;
  arweaveTxId?: string | null;
  commitTxSignature?: string;
  error?: string;
};

async function persistCommittedCommentsBulk(params: {
  batchRowId: string;
  onChainBatchId: bigint;
  merkleRootHex: string;
  sig: string;
  slot: bigint;
  solanaBatchPubkey: string;
  arweaveTxId: string | null;
  sorted: Array<{ id: string; arweaveTxId: string | null }>;
  leafBuffers: Buffer[];
  layers: Buffer[][];
}): Promise<void> {
  // H-V4-31: Bulk-update committed comment rows in chunks via UPDATE ... FROM (VALUES ...)
  // inside a 30s transaction instead of N individual UPDATE round-trips.
  const COMMENT_UPDATE_CHUNK = 250;
  await prisma.$transaction(
    async (tx) => {
      for (let start = 0; start < params.sorted.length; start += COMMENT_UPDATE_CHUNK) {
        const slice = params.sorted.slice(start, start + COMMENT_UPDATE_CHUNK);
        const values = slice.map((row, offset) => {
          const i = start + offset;
          const proofJson = JSON.stringify(merkleProofForLeaf(params.layers, i));
          const fallbackArweave = row.arweaveTxId ?? params.arweaveTxId ?? null;
          return Prisma.sql`(${row.id}::text, ${i}::integer, ${params.leafBuffers[i].toString("hex")}::text, ${proofJson}::jsonb, ${fallbackArweave}::text)`;
        });
        await tx.$executeRaw(
          Prisma.sql`
            UPDATE "ProtocolComment" AS c
            SET
              "commitmentStatus" = 'committed',
              "committingAt" = NULL,
              "solanaRecordPubkey" = ${params.solanaBatchPubkey},
              "commitTxSignature" = ${params.sig},
              "onChainSlot" = ${params.slot},
              "protocolBatchId" = ${params.batchRowId},
              "onChainBatchId" = ${params.onChainBatchId},
              "leafIndex" = v.leaf_index,
              "leafHash" = v.leaf_hash,
              "merkleRoot" = ${params.merkleRootHex},
              "merkleProof" = v.merkle_proof,
              "arweaveTxId" = COALESCE(c."arweaveTxId", v.arweave_tx_id)
            FROM (VALUES ${Prisma.join(values)}) AS v(id, leaf_index, leaf_hash, merkle_proof, arweave_tx_id)
            WHERE c."id" = v.id
          `,
        );
      }
    },
    { timeout: 30_000 },
  );
}

/**
 * H-5: Reconciles any stranded `'committing'` comment rows whose `ProtocolBatch` was already
 * anchored on Solana & persisted in Postgres (e.g., if the post-confirm `$transaction` failed
 * or crashed). Returns IDs that matched an already-anchored `ProtocolBatch` so stale-lock
 * recovery NEVER resets them back to `'pending'`.
 */
export async function reconcileStrandedCommittingComments(): Promise<{
  reconciled: number;
  protectedIds: Set<string>;
}> {
  const protectedIds = new Set<string>();
  if (
    typeof prisma.protocolBatch?.findMany !== "function" ||
    typeof prisma.protocolComment?.findMany !== "function"
  ) {
    return { reconciled: 0, protectedIds };
  }

  const committingRows = await prisma.protocolComment.findMany({
    where: { commitmentStatus: "committing" },
    orderBy: [{ committingAt: "asc" }, { createdAt: "asc" }],
    take: 2000,
    select: {
      id: true,
      appId: true,
      targetHash: true,
      cidHash: true,
      authorWallet: true,
      arweaveTxId: true,
      committingAt: true,
      createdAt: true,
    },
  });
  if (committingRows.length === 0) {
    return { reconciled: 0, protectedIds };
  }

  const appIds = Array.from(new Set(committingRows.map((r) => r.appId)));
  const recentBatches = await prisma.protocolBatch.findMany({
    where: {
      appId: { in: appIds },
      commitTxSignature: { not: null },
    },
    orderBy: { createdAt: "desc" },
    take: 200,
    select: {
      id: true,
      appId: true,
      onChainBatchId: true,
      merkleRoot: true,
      arweaveTxId: true,
      leafCount: true,
      commitTxSignature: true,
      solanaBatchPubkey: true,
      onChainSlot: true,
    },
  });
  if (recentBatches.length === 0) {
    return { reconciled: 0, protectedIds };
  }

  const batchByKey = new Map<string, (typeof recentBatches)[number]>();
  for (const b of recentBatches) {
    batchByKey.set(`${b.appId}:${b.onChainBatchId.toString()}`, b);
  }

  const byApp = new Map<string, typeof committingRows>();
  for (const row of committingRows) {
    const list = byApp.get(row.appId) ?? [];
    list.push(row);
    byApp.set(row.appId, list);
  }

  let reconciled = 0;

  const tryReconcileGroup = async (
    appId: string,
    group: typeof committingRows,
  ): Promise<boolean> => {
    if (group.length === 0) return false;
    const sorted = [...group].sort((a, b) => a.id.localeCompare(b.id));
    const onChainBatchId = batchIdFromCommentIds(sorted.map((r) => r.id));
    const batch = batchByKey.get(`${appId}:${onChainBatchId.toString()}`);
    if (!batch || !batch.commitTxSignature || batch.leafCount !== sorted.length) {
      return false;
    }

    const leafMetas: CommentLeafMeta[] = sorted.map((r) => ({
      id: r.id,
      appId: r.appId,
      targetHash: r.targetHash,
      cidHash: r.cidHash,
      author: r.authorWallet,
    }));
    const leafBuffers = leafMetas.map(leafHashForComment);
    const { root, layers } = buildMerkleTree(leafBuffers);
    const merkleRootHex = root.toString("hex");
    if (merkleRootHex !== batch.merkleRoot) {
      return false;
    }

    // Cryptographically verified match against an already-anchored ProtocolBatch:
    // protect these IDs even if the DB write below hits a transient error.
    for (const r of sorted) {
      protectedIds.add(r.id);
    }

    try {
      await withBoundedDbRetries("reconcile.protocolComment.bulkCommit", () =>
        persistCommittedCommentsBulk({
          batchRowId: batch.id,
          onChainBatchId: batch.onChainBatchId,
          merkleRootHex,
          sig: batch.commitTxSignature!,
          slot: batch.onChainSlot ?? BigInt(0),
          solanaBatchPubkey: batch.solanaBatchPubkey ?? SOLANA_MEMO_PROGRAM_ID,
          arweaveTxId: batch.arweaveTxId,
          sorted,
          leafBuffers,
          layers,
        }),
      );
      reconciled += sorted.length;
      console.warn(
        "[committer] Reconciled stranded 'committing' comments to already-anchored ProtocolBatch",
        JSON.stringify({
          appId,
          batchRowId: batch.id,
          onChainBatchId: batch.onChainBatchId.toString(),
          commitTxSignature: batch.commitTxSignature,
          leafCount: sorted.length,
        }),
      );
    } catch (err) {
      console.error(
        "[committer] ALERT: failed to reconcile stranded 'committing' comments against anchored ProtocolBatch; keeping protected",
        JSON.stringify({
          alert: "committer_reconcile_failed",
          batchType: "comment",
          appId,
          batchRowId: batch.id,
          commitTxSignature: batch.commitTxSignature,
          leafCount: sorted.length,
          error: redactRpcError(err),
        }),
      );
    }
    return true;
  };

  for (const [appId, appRows] of byApp.entries()) {
    const byClaimTime = new Map<string, typeof committingRows>();
    for (const row of appRows) {
      const key = row.committingAt ? row.committingAt.toISOString() : "legacy";
      const bucket = byClaimTime.get(key) ?? [];
      bucket.push(row);
      byClaimTime.set(key, bucket);
    }

    const unmatched: typeof committingRows = [];
    for (const bucket of byClaimTime.values()) {
      const matched = await tryReconcileGroup(appId, bucket);
      if (!matched) {
        unmatched.push(...bucket);
      }
    }

    if (unmatched.length > 0 && byClaimTime.size > 1) {
      await tryReconcileGroup(appId, unmatched);
    }
  }

  return { reconciled, protectedIds };
}

/**
 * Anchors a group of pending comments for one app as a single RFC-6962 Merkle
 * root via the Solana SPL Memo Program (~0.000005 SOL flat fee, zero PDA rent).
 */
async function commitAppBatch(rows: PendingComment[]): Promise<CommitBatchResult | null> {
  if (rows.length === 0) return null;

  const candidateIds = rows.map((r) => r.id);
  const claimedRows = await prisma.$queryRaw<Array<{ id: string }>>(
    Prisma.sql`UPDATE "ProtocolComment" SET "commitmentStatus" = 'committing', "committingAt" = NOW() WHERE "id" IN (${Prisma.join(candidateIds)}) AND "commitmentStatus" = 'pending' RETURNING "id"`,
  );
  if (claimedRows.length === 0) return null;

  const claimedIdSet = new Set(claimedRows.map((r) => r.id));
  const claimed = rows.filter((r) => claimedIdSet.has(r.id));
  if (claimed.length === 0) return null;

  const appId = claimed[0].appId;
  const privyWallet = getPrivySolanaServerWallet();
  const fallbackKeypair = privyWallet ? null : loadFallbackCommitterKeypair();

  const sorted = [...claimed].sort((a, b) => a.id.localeCompare(b.id));
  const commentIds = sorted.map((r) => r.id);

  if (!privyWallet && !fallbackKeypair) {
    if (process.env.NODE_ENV === "production") {
      // M-V4-27: Never silently mark rows "indexed" in production when committer wallet is unconfigured.
      console.error(
        "[committer] No Solana committer wallet configured in production (PRIVY_SOLANA_PRIZE_WALLET_ID / COMMITTER_KEYPAIR); keeping batch pending for app",
        appId,
      );
      await prisma.protocolComment.updateMany({
        where: { id: { in: commentIds }, commitmentStatus: "committing" },
        data: { commitmentStatus: "pending", committingAt: null },
      });
      return {
        appId,
        leafCount: sorted.length,
        status: "failed",
        error: "Solana committer wallet not configured",
      };
    }
    await prisma.protocolComment.updateMany({
      where: { id: { in: commentIds }, commitmentStatus: "committing" },
      data: { commitmentStatus: "indexed", committingAt: null },
    });
    return { appId, leafCount: sorted.length, status: "indexed" };
  }

  // Phase 1: Pre-anchor preparation & Solana SPL Memo v2 broadcast/confirmation.
  // Only failures here (before a confirmed signature is returned) may reset rows to "pending".
  let onChainBatchId: bigint;
  let leafBuffers: Buffer[];
  let layers: Buffer[][];
  let merkleRootHex: string;
  let treeIdHashHex: string;
  let manifestCid: string;
  let manifestCidHash: string;
  let arweaveTxId: string | null;
  let anchoredSig: string;
  let anchoredSlot: number;

  try {
    onChainBatchId = batchIdFromCommentIds(commentIds);

    const leafMetas: CommentLeafMeta[] = sorted.map((r) => ({
      id: r.id,
      appId: r.appId,
      targetHash: r.targetHash,
      cidHash: r.cidHash,
      author: r.authorWallet,
    }));
    leafBuffers = leafMetas.map(leafHashForComment);
    const tree = buildMerkleTree(leafBuffers);
    layers = tree.layers;
    merkleRootHex = tree.root.toString("hex");
    treeIdHashHex = sha256Hex(`batch:${appId}:${onChainBatchId.toString()}`);

    // Hydrate canonical signed JSON: local `cpv1_` comments reconstruct directly from
    // `ProtocolComment` (including exact `signedCreatedAt`) with zero `ProtocolIpfsBlob` reads,
    // while legacy pre-migration CIDs still consult `ProtocolIpfsBlob` when present.
    const isLocalCid = (cid: string): boolean => {
      try {
        if (typeof ipfs.isLocalCommentCid === "function") {
          return ipfs.isLocalCommentCid(cid);
        }
      } catch {
        /* partial test mock of @/lib/protocol/ipfs */
      }
      return /^cpv1_[a-f0-9]{64}$/.test(cid);
    };
    const legacyCommentCids = Array.from(
      new Set(sorted.map((r) => r.cid).filter((cid) => Boolean(cid) && !isLocalCid(cid))),
    );
    const commentBlobs =
      legacyCommentCids.length > 0
        ? await prisma.protocolIpfsBlob.findMany({
            where: { cid: { in: legacyCommentCids } },
            select: { cid: true, json: true },
          })
        : [];
    const commentObjByCid = new Map<string, Record<string, unknown>>();
    for (const blob of commentBlobs) {
      try {
        const parsed = JSON.parse(blob.json) as Record<string, unknown>;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          commentObjByCid.set(blob.cid, parsed);
        }
      } catch {
        /* fallback to DB reconstruction */
      }
    }

    // Include each comment's full canonical signed object inline inside the batch manifest
    // pinned ONCE to Pinata + Arweave (1 Pinata request per up to 1,000 comments) so any
    // third party starting from Solana Memo -> manifestCid -> IPFS/Arweave can independently
    // verify all Ed25519 signatures and rebuild the full comment log without Postgres.
    const batchManifestLeaves = leafMetas.map((meta, leafIndex) => {
      const row = sorted[leafIndex];
      return {
        leafIndex,
        leafHash: leafBuffers[leafIndex].toString("hex"),
        commentId: meta.id,
        cid: row.cid,
        ipfsUri: `ipfs://${row.cid}`,
        cidHash: meta.cidHash,
        targetHash: meta.targetHash,
        targetType: row.targetType,
        parentId: row.parentId,
        author: meta.author,
        ...(row.arweaveTxId ? { arweaveTxId: row.arweaveTxId } : {}),
        createdAt: row.signedCreatedAt ?? row.createdAt.toISOString(),
        comment: hydrateCanonicalComment(row, commentObjByCid.get(row.cid)),
      };
    });

    const batchManifestObj = {
      version: 1,
      schema: "comment-protocol-batch-manifest.v1",
      anchor: "solana-memo-v2",
      appId,
      onChainBatchId: onChainBatchId.toString(),
      merkleRoot: merkleRootHex,
      treeIdHash: treeIdHashHex,
      leafCount: sorted.length,
      leaves: batchManifestLeaves,
    };

    const [pinnedManifest, arweaveUpload] = await Promise.all([
      ipfs.pinJsonObject("comment-protocol-batch-manifest.v1", batchManifestObj),
      uploadJsonToArweave("comment-protocol-batch-manifest.v1", batchManifestObj, [
        { name: "Protocol-App", value: appId },
        { name: "Batch-Id", value: onChainBatchId.toString() },
        { name: "Merkle-Root", value: merkleRootHex },
      ]),
    ]);
    manifestCid = pinnedManifest.cid;
    manifestCidHash = pinnedManifest.cidHash;

    // Enforce real Pinata CID for the batch-level manifest in prod (per-comment local
    // `cpv1_` CIDs are embedded inline inside the batch bundle above and never trigger this).
    assertNonSyntheticInProd(manifestCid, "manifest");
    arweaveTxId = arweaveUpload?.arweaveTxId ?? null;

    // Compact UTF-8 Memo payload (~230 bytes with Arweave TX ID, well within Solana's 566-byte limit).
    const memoPayload = JSON.stringify({
      p: "comment-protocol",
      v: 1,
      app: appId,
      b: onChainBatchId.toString(),
      n: sorted.length,
      r: merkleRootHex,
      m: manifestCid,
      ...(arweaveTxId ? { ar: arweaveTxId } : {}),
    });

    const anchored = await anchorSolanaMemo(memoPayload);
    if (!anchored) {
      throw new Error("Solana committer wallet unavailable");
    }
    anchoredSig = anchored.sig;
    anchoredSlot = anchored.slot;
  } catch (err) {
    const cleanErr = redactRpcError(err);
    console.error("[committer] memo batch anchor failed for app", appId, cleanErr);
    await prisma.protocolComment.updateMany({
      where: { id: { in: commentIds }, commitmentStatus: "committing" },
      data: { commitmentStatus: "pending", committingAt: null },
    });
    return {
      appId,
      leafCount: sorted.length,
      status: "failed",
      error: cleanErr,
    };
  }

  // Phase 2 (H-5): Post-confirm DB persistence — strictly OUTSIDE pre-anchor try/catch.
  // Once `anchorSolanaMemo` has returned a confirmed signature, NEVER reset `'committing'`
  // rows back to `'pending'`. Persist `ProtocolBatch` first with bounded retries, then
  // bulk-commit the comment rows (so any failure reconciles safely without re-anchoring).
  let batchRowId: string | null = null;
  try {
    const batchRow = await withBoundedDbRetries("protocolBatch.upsert", () =>
      prisma.protocolBatch.upsert({
        where: { appId_onChainBatchId: { appId, onChainBatchId } },
        create: {
          appId,
          onChainBatchId,
          merkleRoot: merkleRootHex,
          treeIdHash: treeIdHashHex,
          manifestCid,
          manifestCidHash,
          arweaveTxId,
          leafCount: sorted.length,
          commitTxSignature: anchoredSig,
          solanaBatchPubkey: SOLANA_MEMO_PROGRAM_ID,
          onChainSlot: BigInt(anchoredSlot),
        },
        update: {
          commitTxSignature: anchoredSig,
          solanaBatchPubkey: SOLANA_MEMO_PROGRAM_ID,
          onChainSlot: BigInt(anchoredSlot),
          ...(arweaveTxId ? { arweaveTxId } : {}),
        },
      }),
    );
    batchRowId = batchRow.id;

    await withBoundedDbRetries("protocolComment.bulkCommit", () =>
      persistCommittedCommentsBulk({
        batchRowId: batchRow.id,
        onChainBatchId,
        merkleRootHex,
        sig: anchoredSig,
        slot: BigInt(anchoredSlot),
        solanaBatchPubkey: SOLANA_MEMO_PROGRAM_ID,
        arweaveTxId,
        sorted,
        leafBuffers,
        layers,
      }),
    );

    return {
      appId,
      leafCount: sorted.length,
      status: "committed",
      onChainBatchId: onChainBatchId.toString(),
      merkleRoot: merkleRootHex,
      manifestCid,
      arweaveTxId,
      commitTxSignature: anchoredSig,
    };
  } catch (persistErr) {
    const cleanErr = redactRpcError(persistErr);
    console.error(
      "[committer] ALERT: post-confirm DB persistence failed after Solana Memo anchor; keeping rows in 'committing' (NOT resetting to 'pending')",
      JSON.stringify({
        alert: "committer_post_anchor_persist_failed",
        batchType: "comment",
        appId,
        batchRowId,
        onChainBatchId: onChainBatchId.toString(),
        merkleRoot: merkleRootHex,
        manifestCid,
        commitTxSignature: anchoredSig,
        onChainSlot: anchoredSlot,
        leafCount: sorted.length,
        error: cleanErr,
      }),
    );
    return {
      appId,
      leafCount: sorted.length,
      status: "failed",
      onChainBatchId: onChainBatchId.toString(),
      merkleRoot: merkleRootHex,
      manifestCid,
      arweaveTxId,
      commitTxSignature: anchoredSig,
      error: cleanErr,
    };
  }
}

/**
 * @deprecated Per-comment commits replaced by daily multi-leaf Memo batching in processPendingCommits.
 */
export async function enqueueCommentCommit(_commentId: string): Promise<void> {
  /* no-op — daily cron batches pending comments */
}

export type ActionBatchResult = {
  appId: string;
  actionCount: number;
  status: "committed" | "indexed" | "failed";
  onChainBatchId?: string;
  merkleRoot?: string;
  bundleCid?: string;
  arweaveTxId?: string | null;
  commitTxSignature?: string;
  error?: string;
};

export type QueuedActionItem = {
  kind: "vote" | "delete" | "moderation";
  rowId: string;
  appId: string;
  signature: string | null;
  payload: CanonicalActionV1;
};

function estimateQueuedActionLeafBytes(item: Pick<QueuedActionItem, "kind" | "payload">): number {
  return (
    Buffer.byteLength(JSON.stringify(item.payload), "utf8") +
    ACTION_LEAF_METADATA_OVERHEAD_BYTES
  );
}

/**
 * M-15: Splits a single app's pending signed actions into sub-batches constrained by BOTH
 * leaf count (`<= 1,000`) and serialized JSON byte budget (`<= MAX_BATCH_MANIFEST_BYTES`, 1.5 MiB)
 * matching comment batches so every action bundle stays safely under the 2 MiB Indexer cap.
 */
export function chunkActionsByBundleByteBudget<
  T extends Pick<QueuedActionItem, "kind" | "payload">,
>(
  items: T[],
  maxBytes = MAX_BATCH_MANIFEST_BYTES,
  maxLeaves = MAX_ACTION_BATCH_LEAVES,
): T[][] {
  if (items.length === 0) return [];
  const chunks: T[][] = [];
  let current: T[] = [];
  let currentBytes = MANIFEST_ENVELOPE_OVERHEAD_BYTES;

  for (const item of items) {
    const leafBytes = estimateQueuedActionLeafBytes(item);
    if (
      current.length > 0 &&
      (current.length >= maxLeaves || currentBytes + leafBytes > maxBytes)
    ) {
      chunks.push(current);
      current = [];
      currentBytes = MANIFEST_ENVELOPE_OVERHEAD_BYTES;
    }
    current.push(item);
    currentBytes += leafBytes;
  }

  if (current.length > 0) {
    chunks.push(current);
  }
  return chunks;
}

async function persistCommittedActionsBulk(params: {
  batchRowId: string;
  sorted: QueuedActionItem[];
  leafBuffers: Buffer[];
}): Promise<void> {
  // H-V4-31: Replace up to 2,000 sequential updateMany round-trips with chunked bulk
  // `UPDATE ... FROM (VALUES ...)` statements inside a 30s `$transaction`.
  const voteUpdates: Array<{ id: string; sig: string | null; leafIndex: number; leafHex: string }> = [];
  const deleteUpdateIds: string[] = [];
  const modUpdates: Array<{ id: string; leafIndex: number; leafHex: string }> = [];

  for (let i = 0; i < params.sorted.length; i += 1) {
    const item = params.sorted[i];
    const leafHex = params.leafBuffers[i].toString("hex");
    if (item.kind === "vote") {
      voteUpdates.push({ id: item.rowId, sig: item.signature, leafIndex: i, leafHex });
    } else if (item.kind === "delete") {
      deleteUpdateIds.push(item.rowId);
    } else {
      modUpdates.push({ id: item.rowId, leafIndex: i, leafHex });
    }
  }

  const ACTION_BULK_CHUNK = 500;
  await prisma.$transaction(
    async (tx) => {
      for (let start = 0; start < voteUpdates.length; start += ACTION_BULK_CHUNK) {
        const slice = voteUpdates.slice(start, start + ACTION_BULK_CHUNK);
        const values = slice.map(
          (v) =>
            Prisma.sql`(${v.id}::text, ${v.sig}::text, ${v.leafIndex}::integer, ${v.leafHex}::text)`,
        );
        // Preserve signature guard so mid-flight vote flips stay pending.
        await tx.$executeRaw(
          Prisma.sql`
            UPDATE "ProtocolCommentVote" AS pv
            SET
              "commitmentStatus" = 'committed',
              "committingAt" = NULL,
              "actionBatchId" = ${params.batchRowId},
              "leafIndex" = v.leaf_index,
              "leafHash" = v.leaf_hash
            FROM (VALUES ${Prisma.join(values)}) AS v(id, sig, leaf_index, leaf_hash)
            WHERE pv."id" = v.id
              AND pv."commitmentStatus" = 'committing'
              AND (v.sig IS NULL OR pv."signature" = v.sig)
          `,
        );
      }

      if (deleteUpdateIds.length > 0) {
        await tx.protocolComment.updateMany({
          where: {
            id: { in: deleteUpdateIds },
            deleteCommitmentStatus: "committing",
          },
          data: {
            deleteCommitmentStatus: "committed",
            deleteCommittingAt: null,
            deleteActionBatchId: params.batchRowId,
          },
        });
      }

      for (let start = 0; start < modUpdates.length; start += ACTION_BULK_CHUNK) {
        const slice = modUpdates.slice(start, start + ACTION_BULK_CHUNK);
        const values = slice.map(
          (m) => Prisma.sql`(${m.id}::text, ${m.leafIndex}::integer, ${m.leafHex}::text)`,
        );
        await tx.$executeRaw(
          Prisma.sql`
            UPDATE "ProtocolModerationAction" AS ma
            SET
              "commitmentStatus" = 'committed',
              "committingAt" = NULL,
              "actionBatchId" = ${params.batchRowId},
              "leafIndex" = v.leaf_index,
              "leafHash" = v.leaf_hash
            FROM (VALUES ${Prisma.join(values)}) AS v(id, leaf_index, leaf_hash)
            WHERE ma."id" = v.id
              AND ma."commitmentStatus" = 'committing'
          `,
        );
      }
    },
    { timeout: 30_000 },
  );
}

/**
 * H-5: Reconciles any stranded `'committing'` action rows whose `ProtocolActionBatch` was already
 * anchored on Solana & persisted in Postgres. Returns protected IDs per table so stale-lock
 * recovery NEVER resets already-anchored actions back to `'pending'`.
 */
export async function reconcileStrandedCommittingActions(): Promise<{
  reconciled: number;
  protectedVoteIds: Set<string>;
  protectedDeleteIds: Set<string>;
  protectedModIds: Set<string>;
}> {
  const protectedVoteIds = new Set<string>();
  const protectedDeleteIds = new Set<string>();
  const protectedModIds = new Set<string>();

  if (typeof prisma.protocolActionBatch?.findMany !== "function") {
    return { reconciled: 0, protectedVoteIds, protectedDeleteIds, protectedModIds };
  }

  const [committingVotes, committingDeletes, committingMods] = await Promise.all([
    prisma.protocolCommentVote.findMany({
      where: { commitmentStatus: "committing", signedPayloadJson: { not: null } },
      orderBy: [{ committingAt: "asc" }, { updatedAt: "asc" }],
      take: 2000,
      select: {
        id: true,
        signature: true,
        signedPayloadJson: true,
        comment: { select: { appId: true } },
      },
    }),
    prisma.protocolComment.findMany({
      where: { deleteCommitmentStatus: "committing", deletePayloadJson: { not: null } },
      orderBy: [{ deleteCommittingAt: "asc" }, { authorDeletedAt: "asc" }],
      take: 500,
      select: {
        id: true,
        appId: true,
        deleteSignature: true,
        deletePayloadJson: true,
      },
    }),
    prisma.protocolModerationAction.findMany({
      where: { commitmentStatus: "committing", signedPayloadJson: { not: null } },
      orderBy: [{ committingAt: "asc" }, { createdAt: "asc" }],
      take: 500,
      select: {
        id: true,
        signature: true,
        signedPayloadJson: true,
        comment: { select: { appId: true } },
      },
    }),
  ]);

  const byApp = new Map<string, QueuedActionItem[]>();
  const push = (item: QueuedActionItem) => {
    const list = byApp.get(item.appId) ?? [];
    list.push(item);
    byApp.set(item.appId, list);
  };

  for (const v of committingVotes) {
    if (!v.signedPayloadJson) continue;
    try {
      push({
        kind: "vote",
        rowId: v.id,
        appId: v.comment.appId,
        signature: v.signature,
        payload: JSON.parse(v.signedPayloadJson) as CanonicalActionV1,
      });
    } catch {
      /* ignore unparseable payload during reconciliation */
    }
  }
  for (const d of committingDeletes) {
    if (!d.deletePayloadJson) continue;
    try {
      push({
        kind: "delete",
        rowId: d.id,
        appId: d.appId,
        signature: d.deleteSignature,
        payload: JSON.parse(d.deletePayloadJson) as CanonicalActionV1,
      });
    } catch {
      /* ignore */
    }
  }
  for (const m of committingMods) {
    if (!m.signedPayloadJson) continue;
    try {
      push({
        kind: "moderation",
        rowId: m.id,
        appId: m.comment.appId,
        signature: m.signature,
        payload: JSON.parse(m.signedPayloadJson) as CanonicalActionV1,
      });
    } catch {
      /* ignore */
    }
  }

  if (byApp.size === 0) {
    return { reconciled: 0, protectedVoteIds, protectedDeleteIds, protectedModIds };
  }

  const recentBatches = await prisma.protocolActionBatch.findMany({
    where: {
      appId: { in: Array.from(byApp.keys()) },
      commitTxSignature: { not: null },
    },
    orderBy: { createdAt: "desc" },
    take: 200,
    select: {
      id: true,
      appId: true,
      onChainBatchId: true,
      merkleRoot: true,
      actionCount: true,
      commitTxSignature: true,
    },
  });
  if (recentBatches.length === 0) {
    return { reconciled: 0, protectedVoteIds, protectedDeleteIds, protectedModIds };
  }

  const batchByKey = new Map<string, (typeof recentBatches)[number]>();
  for (const b of recentBatches) {
    batchByKey.set(`${b.appId}:${b.onChainBatchId.toString()}`, b);
  }

  let reconciled = 0;

  const tryReconcileSlice = async (
    appId: string,
    sortedSlice: QueuedActionItem[],
  ): Promise<boolean> => {
    if (sortedSlice.length === 0) return false;
    const leafBuffers = sortedSlice.map((item) => leafHashForAction(item.payload));
    const { root } = buildMerkleTree(leafBuffers);
    const merkleRootHex = root.toString("hex");
    const onChainBatchId = batchIdFromCommentIds(
      sortedSlice.map((item, idx) => `${item.kind}:${item.rowId}:${leafBuffers[idx].toString("hex")}`),
    );
    const batch = batchByKey.get(`${appId}:${onChainBatchId.toString()}`);
    if (
      !batch ||
      !batch.commitTxSignature ||
      batch.actionCount !== sortedSlice.length ||
      batch.merkleRoot !== merkleRootHex
    ) {
      return false;
    }

    for (const item of sortedSlice) {
      if (item.kind === "vote") protectedVoteIds.add(item.rowId);
      else if (item.kind === "delete") protectedDeleteIds.add(item.rowId);
      else protectedModIds.add(item.rowId);
    }

    try {
      await withBoundedDbRetries("reconcile.protocolAction.bulkCommit", () =>
        persistCommittedActionsBulk({
          batchRowId: batch.id,
          sorted: sortedSlice,
          leafBuffers,
        }),
      );
      reconciled += sortedSlice.length;
      console.warn(
        "[committer] Reconciled stranded 'committing' actions to already-anchored ProtocolActionBatch",
        JSON.stringify({
          appId,
          batchRowId: batch.id,
          onChainBatchId: batch.onChainBatchId.toString(),
          commitTxSignature: batch.commitTxSignature,
          actionCount: sortedSlice.length,
        }),
      );
    } catch (err) {
      console.error(
        "[committer] ALERT: failed to reconcile stranded 'committing' actions against anchored ProtocolActionBatch; keeping protected",
        JSON.stringify({
          alert: "committer_reconcile_failed",
          batchType: "action",
          appId,
          batchRowId: batch.id,
          commitTxSignature: batch.commitTxSignature,
          actionCount: sortedSlice.length,
          error: redactRpcError(err),
        }),
      );
    }
    return true;
  };

  for (const [appId, items] of byApp.entries()) {
    const sorted = [...items].sort((a, b) =>
      `${a.kind}:${a.rowId}` < `${b.kind}:${b.rowId}`
        ? -1
        : `${a.kind}:${a.rowId}` > `${b.kind}:${b.rowId}`
          ? 1
          : 0,
    );
    const subBatches = chunkActionsByBundleByteBudget(
      sorted,
      MAX_BATCH_MANIFEST_BYTES,
      MAX_ACTION_BATCH_LEAVES,
    );
    let anyMatched = false;
    for (const subBatch of subBatches) {
      if (await tryReconcileSlice(appId, subBatch)) {
        anyMatched = true;
      }
    }
    if (!anyMatched && subBatches.length > 1) {
      await tryReconcileSlice(appId, sorted);
    }
  }

  return { reconciled, protectedVoteIds, protectedDeleteIds, protectedModIds };
}

/**
 * Batch-pins pending signed votes, author deletes, and moderation labels into
 * byte-budgeted (`<= 1.5 MiB`, `<= 1,000` leaves) IPFS JSON bundles per active app
 * and anchors each bundle's RFC-6962 Merkle root via SPL Memo v2.
 * Uses atomic `UPDATE ... RETURNING` claims + signature guards so concurrent cron
 * runs never double-anchor and mid-flight vote flips are never clobbered.
 */
export async function processPendingActionBatches(limit = 2000): Promise<{
  processed: number;
  batches: ActionBatchResult[];
}> {
  // H-5: Reconcile any stranded `'committing'` actions that already have a persisted
  // anchored `ProtocolActionBatch` BEFORE running stale-lock recovery.
  const { protectedVoteIds, protectedDeleteIds, protectedModIds } =
    await reconcileStrandedCommittingActions();

  // M-V4-27: Recover stale locks strictly using `committingAt` (with fallback only for legacy null rows),
  // excluding any rows already verified against a persisted `ProtocolActionBatch`.
  const staleBefore = new Date(Date.now() - 15 * 60 * 1000);
  await Promise.all([
    prisma.protocolCommentVote.updateMany({
      where: {
        commitmentStatus: "committing",
        ...(protectedVoteIds.size > 0
          ? { id: { notIn: Array.from(protectedVoteIds) } }
          : {}),
        OR: [
          { committingAt: { lt: staleBefore } },
          { committingAt: null, updatedAt: { lt: staleBefore } },
        ],
      },
      data: { commitmentStatus: "pending", committingAt: null },
    }),
    prisma.protocolComment.updateMany({
      where: {
        deleteCommitmentStatus: "committing",
        ...(protectedDeleteIds.size > 0
          ? { id: { notIn: Array.from(protectedDeleteIds) } }
          : {}),
        OR: [
          { deleteCommittingAt: { lt: staleBefore } },
          { deleteCommittingAt: null, authorDeletedAt: { lt: staleBefore } },
        ],
      },
      data: { deleteCommitmentStatus: "pending", deleteCommittingAt: null },
    }),
    prisma.protocolModerationAction.updateMany({
      where: {
        commitmentStatus: "committing",
        ...(protectedModIds.size > 0
          ? { id: { notIn: Array.from(protectedModIds) } }
          : {}),
        OR: [
          { committingAt: { lt: staleBefore } },
          { committingAt: null, createdAt: { lt: staleBefore } },
        ],
      },
      data: { commitmentStatus: "pending", committingAt: null },
    }),
  ]);

  const [pendingVotes, pendingDeletes, pendingMods] = await Promise.all([
    prisma.protocolCommentVote.findMany({
      where: {
        commitmentStatus: "pending",
        signedPayloadJson: { not: null },
      },
      orderBy: { updatedAt: "asc" },
      take: limit,
      select: {
        id: true,
        signature: true,
        signedPayloadJson: true,
        comment: { select: { appId: true } },
      },
    }),
    prisma.protocolComment.findMany({
      where: {
        deleteCommitmentStatus: "pending",
        deletePayloadJson: { not: null },
      },
      orderBy: { authorDeletedAt: "asc" },
      take: Math.min(limit, 500),
      select: {
        id: true,
        appId: true,
        deleteSignature: true,
        deletePayloadJson: true,
      },
    }),
    prisma.protocolModerationAction.findMany({
      where: {
        commitmentStatus: "pending",
        signedPayloadJson: { not: null },
      },
      orderBy: { createdAt: "asc" },
      take: Math.min(limit, 500),
      select: {
        id: true,
        signature: true,
        signedPayloadJson: true,
        comment: { select: { appId: true } },
      },
    }),
  ]);

  // Atomically claim candidate rows with `committingAt = NOW()` (M-V4-27)
  const claimedVoteIds = new Set<string>();
  if (pendingVotes.length > 0) {
    const ids = pendingVotes.map((v) => v.id);
    const rows = await prisma.$queryRaw<Array<{ id: string }>>(
      Prisma.sql`UPDATE "ProtocolCommentVote" SET "commitmentStatus" = 'committing', "committingAt" = NOW() WHERE "id" IN (${Prisma.join(ids)}) AND "commitmentStatus" = 'pending' RETURNING "id"`,
    );
    for (const r of rows) claimedVoteIds.add(r.id);
  }
  const claimedDeleteIds = new Set<string>();
  if (pendingDeletes.length > 0) {
    const ids = pendingDeletes.map((d) => d.id);
    const rows = await prisma.$queryRaw<Array<{ id: string }>>(
      Prisma.sql`UPDATE "ProtocolComment" SET "deleteCommitmentStatus" = 'committing', "deleteCommittingAt" = NOW() WHERE "id" IN (${Prisma.join(ids)}) AND "deleteCommitmentStatus" = 'pending' RETURNING "id"`,
    );
    for (const r of rows) claimedDeleteIds.add(r.id);
  }
  const claimedModIds = new Set<string>();
  if (pendingMods.length > 0) {
    const ids = pendingMods.map((m) => m.id);
    const rows = await prisma.$queryRaw<Array<{ id: string }>>(
      Prisma.sql`UPDATE "ProtocolModerationAction" SET "commitmentStatus" = 'committing', "committingAt" = NOW() WHERE "id" IN (${Prisma.join(ids)}) AND "commitmentStatus" = 'pending' RETURNING "id"`,
    );
    for (const r of rows) claimedModIds.add(r.id);
  }

  const byApp = new Map<string, QueuedActionItem[]>();
  const pushItem = (item: QueuedActionItem) => {
    const list = byApp.get(item.appId) ?? [];
    list.push(item);
    byApp.set(item.appId, list);
  };

  for (const v of pendingVotes) {
    if (!claimedVoteIds.has(v.id) || !v.signedPayloadJson) continue;
    try {
      pushItem({
        kind: "vote",
        rowId: v.id,
        appId: v.comment.appId,
        signature: v.signature,
        payload: JSON.parse(v.signedPayloadJson) as CanonicalActionV1,
      });
    } catch {
      await prisma.protocolCommentVote.updateMany({
        where: { id: v.id, commitmentStatus: "committing" },
        data: { commitmentStatus: "invalid", committingAt: null },
      });
    }
  }
  for (const d of pendingDeletes) {
    if (!claimedDeleteIds.has(d.id) || !d.deletePayloadJson) continue;
    try {
      pushItem({
        kind: "delete",
        rowId: d.id,
        appId: d.appId,
        signature: d.deleteSignature,
        payload: JSON.parse(d.deletePayloadJson) as CanonicalActionV1,
      });
    } catch {
      await prisma.protocolComment.updateMany({
        where: { id: d.id, deleteCommitmentStatus: "committing" },
        data: { deleteCommitmentStatus: "invalid", deleteCommittingAt: null },
      });
    }
  }
  for (const m of pendingMods) {
    if (!claimedModIds.has(m.id) || !m.signedPayloadJson) continue;
    try {
      pushItem({
        kind: "moderation",
        rowId: m.id,
        appId: m.comment.appId,
        signature: m.signature,
        payload: JSON.parse(m.signedPayloadJson) as CanonicalActionV1,
      });
    } catch {
      await prisma.protocolModerationAction.updateMany({
        where: { id: m.id, commitmentStatus: "committing" },
        data: { commitmentStatus: "invalid", committingAt: null },
      });
    }
  }

  if (byApp.size === 0) return { processed: 0, batches: [] };

  const batches: ActionBatchResult[] = [];
  let processed = 0;

  for (const [appId, items] of byApp.entries()) {
    const allSorted = [...items].sort((a, b) =>
      `${a.kind}:${a.rowId}` < `${b.kind}:${b.rowId}`
        ? -1
        : `${a.kind}:${a.rowId}` > `${b.kind}:${b.rowId}`
          ? 1
          : 0,
    );

    const privyWallet = getPrivySolanaServerWallet();
    const fallbackKeypair = privyWallet ? null : loadFallbackCommitterKeypair();
    if (!privyWallet && !fallbackKeypair) {
      const voteIds = allSorted.filter((i) => i.kind === "vote").map((i) => i.rowId);
      const deleteIds = allSorted.filter((i) => i.kind === "delete").map((i) => i.rowId);
      const modIds = allSorted.filter((i) => i.kind === "moderation").map((i) => i.rowId);

      if (process.env.NODE_ENV === "production") {
        // M-V4-27: Keep rows pending in production when no committer wallet is configured.
        console.error(
          "[committer] No Solana committer wallet configured in production; leaving action batch pending for app",
          appId,
        );
        if (voteIds.length > 0) {
          await prisma.protocolCommentVote.updateMany({
            where: { id: { in: voteIds }, commitmentStatus: "committing" },
            data: { commitmentStatus: "pending", committingAt: null },
          });
        }
        if (deleteIds.length > 0) {
          await prisma.protocolComment.updateMany({
            where: { id: { in: deleteIds }, deleteCommitmentStatus: "committing" },
            data: { deleteCommitmentStatus: "pending", deleteCommittingAt: null },
          });
        }
        if (modIds.length > 0) {
          await prisma.protocolModerationAction.updateMany({
            where: { id: { in: modIds }, commitmentStatus: "committing" },
            data: { commitmentStatus: "pending", committingAt: null },
          });
        }
        batches.push({
          appId,
          actionCount: allSorted.length,
          status: "failed",
          error: "Solana committer wallet not configured",
        });
        continue;
      }
      if (voteIds.length > 0) {
        await prisma.protocolCommentVote.updateMany({
          where: { id: { in: voteIds }, commitmentStatus: "committing" },
          data: { commitmentStatus: "indexed", committingAt: null },
        });
      }
      if (deleteIds.length > 0) {
        await prisma.protocolComment.updateMany({
          where: { id: { in: deleteIds }, deleteCommitmentStatus: "committing" },
          data: { deleteCommitmentStatus: "indexed", deleteCommittingAt: null },
        });
      }
      if (modIds.length > 0) {
        await prisma.protocolModerationAction.updateMany({
          where: { id: { in: modIds }, commitmentStatus: "committing" },
          data: { commitmentStatus: "indexed", committingAt: null },
        });
      }
      batches.push({ appId, actionCount: allSorted.length, status: "indexed" });
      processed += allSorted.length;
      continue;
    }

    // M-15: Sub-chunk actions by byte budget (1.5 MiB) and leaf count (1,000), matching comment batches.
    const subBatches = chunkActionsByBundleByteBudget(
      allSorted,
      MAX_BATCH_MANIFEST_BYTES,
      MAX_ACTION_BATCH_LEAVES,
    );

    for (const sorted of subBatches) {
      const voteIds = sorted.filter((i) => i.kind === "vote").map((i) => i.rowId);
      const deleteIds = sorted.filter((i) => i.kind === "delete").map((i) => i.rowId);
      const modIds = sorted.filter((i) => i.kind === "moderation").map((i) => i.rowId);

      // Phase 1: Pre-anchor bundle build, pinning, and Solana SPL Memo v2 anchor.
      // Only failures here (before a confirmed signature is returned) may reset rows to "pending".
      let leafBuffers: Buffer[];
      let merkleRootHex: string;
      let onChainBatchId: bigint;
      let bundleCid: string;
      let bundleCidHash: string;
      let actionArweaveTxId: string | null;
      let anchoredSig: string;
      let anchoredSlot: number;

      try {
        leafBuffers = sorted.map((item) => leafHashForAction(item.payload));
        const { root } = buildMerkleTree(leafBuffers);
        merkleRootHex = root.toString("hex");
        onChainBatchId = batchIdFromCommentIds(
          sorted.map((item, idx) => `${item.kind}:${item.rowId}:${leafBuffers[idx].toString("hex")}`),
        );

        const bundleLeaves = sorted.map((item, leafIndex) => ({
          leafIndex,
          leafHash: leafBuffers[leafIndex].toString("hex"),
          kind: item.kind,
          action: item.payload,
        }));

        const actionBundleObj = {
          version: 1,
          schema: "comment-protocol-action-batch.v1",
          anchor: "solana-memo-v2",
          appId,
          onChainBatchId: onChainBatchId.toString(),
          merkleRoot: merkleRootHex,
          actionCount: sorted.length,
          leaves: bundleLeaves,
        };

        const [pinnedBundle, actionArweave] = await Promise.all([
          ipfs.pinJsonObject("comment-protocol-action-batch.v1", actionBundleObj),
          uploadJsonToArweave("comment-protocol-action-batch.v1", actionBundleObj, [
            { name: "Protocol-App", value: appId },
            { name: "Batch-Id", value: onChainBatchId.toString() },
            { name: "Merkle-Root", value: merkleRootHex },
          ]),
        ]);
        bundleCid = pinnedBundle.cid;
        bundleCidHash = pinnedBundle.cidHash;
        assertNonSyntheticInProd(bundleCid, "action-batch");
        actionArweaveTxId = actionArweave?.arweaveTxId ?? null;

        const memoPayload = JSON.stringify({
          p: "comment-protocol",
          v: 1,
          t: "actions",
          app: appId,
          b: onChainBatchId.toString(),
          n: sorted.length,
          r: merkleRootHex,
          m: bundleCid,
          ...(actionArweaveTxId ? { ar: actionArweaveTxId } : {}),
        });

        const anchored = await anchorSolanaMemo(memoPayload);
        if (!anchored) {
          throw new Error("Solana committer wallet unavailable");
        }
        anchoredSig = anchored.sig;
        anchoredSlot = anchored.slot;
      } catch (err) {
        const cleanErr = redactRpcError(err);
        console.error("[committer] action batch anchor failed for app", appId, cleanErr);
        if (voteIds.length > 0) {
          await prisma.protocolCommentVote.updateMany({
            where: { id: { in: voteIds }, commitmentStatus: "committing" },
            data: { commitmentStatus: "pending", committingAt: null },
          });
        }
        if (deleteIds.length > 0) {
          await prisma.protocolComment.updateMany({
            where: { id: { in: deleteIds }, deleteCommitmentStatus: "committing" },
            data: { deleteCommitmentStatus: "pending", deleteCommittingAt: null },
          });
        }
        if (modIds.length > 0) {
          await prisma.protocolModerationAction.updateMany({
            where: { id: { in: modIds }, commitmentStatus: "committing" },
            data: { commitmentStatus: "pending", committingAt: null },
          });
        }
        batches.push({
          appId,
          actionCount: sorted.length,
          status: "failed",
          error: cleanErr,
        });
        continue;
      }

      // Phase 2 (H-5): Post-confirm DB persistence — strictly OUTSIDE pre-anchor try/catch.
      // Once `anchorSolanaMemo` has returned a confirmed signature, NEVER reset `'committing'`
      // rows back to `'pending'`. Persist `ProtocolActionBatch` first with bounded retries,
      // then bulk-commit the action rows (so any failure reconciles safely on the next run).
      let batchRowId: string | null = null;
      try {
        const batchRow = await withBoundedDbRetries("protocolActionBatch.upsert", () =>
          prisma.protocolActionBatch.upsert({
            where: { appId_onChainBatchId: { appId, onChainBatchId } },
            create: {
              appId,
              onChainBatchId,
              merkleRoot: merkleRootHex,
              bundleCid,
              bundleCidHash,
              arweaveTxId: actionArweaveTxId,
              actionCount: sorted.length,
              commitTxSignature: anchoredSig,
              solanaBatchPubkey: SOLANA_MEMO_PROGRAM_ID,
              onChainSlot: BigInt(anchoredSlot),
            },
            update: {
              commitTxSignature: anchoredSig,
              solanaBatchPubkey: SOLANA_MEMO_PROGRAM_ID,
              onChainSlot: BigInt(anchoredSlot),
              ...(actionArweaveTxId ? { arweaveTxId: actionArweaveTxId } : {}),
            },
          }),
        );
        batchRowId = batchRow.id;

        await withBoundedDbRetries("protocolAction.bulkCommit", () =>
          persistCommittedActionsBulk({
            batchRowId: batchRow.id,
            sorted,
            leafBuffers,
          }),
        );

        batches.push({
          appId,
          actionCount: sorted.length,
          status: "committed",
          onChainBatchId: onChainBatchId.toString(),
          merkleRoot: merkleRootHex,
          bundleCid,
          arweaveTxId: actionArweaveTxId,
          commitTxSignature: anchoredSig,
        });
        processed += sorted.length;
      } catch (persistErr) {
        const cleanErr = redactRpcError(persistErr);
        console.error(
          "[committer] ALERT: post-confirm DB persistence failed after action Solana Memo anchor; keeping rows in 'committing' (NOT resetting to 'pending')",
          JSON.stringify({
            alert: "committer_post_anchor_persist_failed",
            batchType: "action",
            appId,
            batchRowId,
            onChainBatchId: onChainBatchId.toString(),
            merkleRoot: merkleRootHex,
            bundleCid,
            commitTxSignature: anchoredSig,
            onChainSlot: anchoredSlot,
            actionCount: sorted.length,
            error: cleanErr,
          }),
        );
        batches.push({
          appId,
          actionCount: sorted.length,
          status: "failed",
          onChainBatchId: onChainBatchId.toString(),
          merkleRoot: merkleRootHex,
          bundleCid,
          arweaveTxId: actionArweaveTxId,
          commitTxSignature: anchoredSig,
          error: cleanErr,
        });
      }
    }
  }

  return { processed, batches };
}

export type DailyTallyReceiptInput = {
  epochDate: string;
  topicType: string;
  topicKey: string;
  windowStartIso: string;
  windowEndIso: string;
  commentBatches: Array<{
    appId: string;
    merkleRoot: string;
    manifestCid: string;
    commitTxSignature: string | null;
  }>;
  actionBatches: Array<{
    appId: string;
    merkleRoot: string;
    bundleCid: string;
    commitTxSignature: string | null;
  }>;
  top30: Array<{
    rank: number;
    wallet: string | null;
    ethWallet: string | null;
    score: number;
    commentCount: number;
    shareBps: number;
    amountMicroUsdc: string;
  }>;
  zkProof?: {
    proofCid: string;
    proofArweaveTxId?: string | null;
    imageId: string;
    proofMode: string;
    journalHash: string;
    claimDigest: string;
    dailyVoteRoot?: string;
    winnerCount?: number;
  } | null;
};

/**
 * Computes a deterministic `dailyVoteRoot` over the epoch's anchored comment & action
 * batch Merkle roots, dual-pins a `comment-protocol-tally-receipt.v1` JSON to IPFS + Arweave,
 * and anchors it via SPL Memo v2 so any verifier (or Option 2A ZK prover) can audit Top-30 payouts.
 */
export async function anchorDailyTallyReceipt(input: DailyTallyReceiptInput): Promise<{
  dailyVoteRoot: string;
  receiptCid: string;
  receiptArweaveTxId: string | null;
  txSignature: string | null;
}> {
  const rootInputs = [
    ...input.commentBatches.map((b) => `c:${b.appId}:${b.merkleRoot}`),
    ...input.actionBatches.map((b) => `a:${b.appId}:${b.merkleRoot}`),
  ].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const batchDailyRoot =
    rootInputs.length > 0
      ? buildMerkleTree(
          rootInputs.map((entry) =>
            Buffer.from(sha256Hex(`daily-root-leaf:${entry}`), "hex"),
          ),
        ).root.toString("hex")
      : sha256Hex(`empty-epoch:${input.epochDate}:${input.topicType}:${input.topicKey}`);

  // When a verified RISC Zero proof is attached, align the anchored `dailyVoteRoot`
  // with the guest's proven `daily_vote_root` while preserving `batchDailyRoot` for batch auditability.
  const provenDailyRoot =
    typeof input.zkProof?.dailyVoteRoot === "string" &&
    /^[a-f0-9]{64}$/i.test(input.zkProof.dailyVoteRoot)
      ? input.zkProof.dailyVoteRoot.toLowerCase()
      : null;
  const dailyVoteRoot = provenDailyRoot ?? batchDailyRoot;

  // M-V4-27: Use canonical `comment-protocol:pool:v1:` domain-separated poolHash matching ZK guest & verifier.
  const poolHash = sha256Hex(`comment-protocol:pool:v1:${input.topicType}:${input.topicKey}`);
  const receiptObj = {
    version: 1,
    schema: "comment-protocol-tally-receipt.v1",
    anchor: "solana-memo-v2",
    epochDate: input.epochDate,
    topicType: input.topicType,
    topicKey: input.topicKey,
    poolHash,
    windowStart: input.windowStartIso,
    windowEnd: input.windowEndIso,
    dailyVoteRoot,
    batchDailyRoot,
    commentBatches: input.commentBatches,
    actionBatches: input.actionBatches,
    top30: input.top30,
    ...(input.zkProof
      ? {
          zkProof: {
            system: "risc0",
            proofCid: input.zkProof.proofCid,
            ...(input.zkProof.proofArweaveTxId
              ? { proofArweaveTxId: input.zkProof.proofArweaveTxId }
              : {}),
            imageId: input.zkProof.imageId,
            proofMode: input.zkProof.proofMode,
            journalHash: input.zkProof.journalHash,
            claimDigest: input.zkProof.claimDigest,
            ...(provenDailyRoot ? { dailyVoteRoot: provenDailyRoot } : {}),
            ...(typeof input.zkProof.winnerCount === "number"
              ? { winnerCount: input.zkProof.winnerCount }
              : {}),
          },
        }
      : {}),
  };

  const [{ cid: receiptCid }, arweaveUpload] = await Promise.all([
    ipfs.pinJsonObject("comment-protocol-tally-receipt.v1", receiptObj),
    uploadJsonToArweave("comment-protocol-tally-receipt.v1", receiptObj, [
      { name: "Epoch-Date", value: input.epochDate },
      { name: "Pool-Hash", value: poolHash },
      { name: "Daily-Vote-Root", value: dailyVoteRoot },
    ]),
  ]);
  assertNonSyntheticInProd(receiptCid, "tally-receipt");
  const receiptArweaveTxId = arweaveUpload?.arweaveTxId ?? null;

  const memoObj: Record<string, unknown> = {
    p: "comment-protocol",
    v: 1,
    t: "tally",
    ph: poolHash.slice(0, 16),
    e: input.epochDate,
    vr: dailyVoteRoot,
    n: input.top30.length,
    m: receiptCid,
    ...(receiptArweaveTxId ? { ar: receiptArweaveTxId } : {}),
    ...(input.zkProof ? { zk: input.zkProof.proofCid } : {}),
  };
  let memoPayload = JSON.stringify(memoObj);
  if (
    input.zkProof?.proofArweaveTxId &&
    Buffer.byteLength(
      JSON.stringify({ ...memoObj, zkar: input.zkProof.proofArweaveTxId }),
      "utf8",
    ) <= 566
  ) {
    memoPayload = JSON.stringify({ ...memoObj, zkar: input.zkProof.proofArweaveTxId });
  }

  const anchored = await anchorSolanaMemo(memoPayload);
  return {
    dailyVoteRoot,
    receiptCid,
    receiptArweaveTxId,
    txSignature: anchored?.sig ?? null,
  };
}

/**
 * Collect pending comments AND pending signed actions (votes, deletes, moderations),
 * group by app, and anchor each app's Merkle root via Solana Memo Program v2.
 */
export async function processPendingCommitsWithDetails(limit = 1000): Promise<{
  processed: number;
  batches: CommitBatchResult[];
  actionsProcessed: number;
  actionBatches: ActionBatchResult[];
  forceIncluded?: {
    scanned: number;
    ingestedComments: number;
    ingestedVotes: number;
  };
}> {
  // Phase 2 Escape Hatch: scan recent Solana SPL Memo v2 Force-Include txs before batching
  // so any censorship-bypassed comment or vote lands in the very next batch automatically.
  let forceIncluded = { scanned: 0, ingestedComments: 0, ingestedVotes: 0 };
  try {
    const { scanRecentForceIncludeMemos } = await import("@/lib/protocol/force-include");
    forceIncluded = await scanRecentForceIncludeMemos(500);
  } catch (err) {
    console.warn(
      "[committer] force-include scan skipped:",
      redactRpcError(err),
    );
  }

  // H-5: Reconcile any stranded `'committing'` comments that already have a persisted
  // anchored `ProtocolBatch` BEFORE running stale-lock recovery.
  const { protectedIds: protectedCommentIds } =
    await reconcileStrandedCommittingComments();

  // M-V4-27: Recover any rows stranded in "committing" using `committingAt` (with fallback for legacy null rows),
  // excluding any rows already verified against a persisted `ProtocolBatch`.
  const staleBefore = new Date(Date.now() - 15 * 60 * 1000);
  await prisma.protocolComment.updateMany({
    where: {
      commitmentStatus: "committing",
      ...(protectedCommentIds.size > 0
        ? { id: { notIn: Array.from(protectedCommentIds) } }
        : {}),
      OR: [
        { committingAt: { lt: staleBefore } },
        { committingAt: null, createdAt: { lt: staleBefore } },
      ],
    },
    data: { commitmentStatus: "pending", committingAt: null },
  });

  const pending = await prisma.protocolComment.findMany({
    where: { commitmentStatus: "pending" },
    orderBy: { createdAt: "asc" },
    take: limit,
    select: {
      id: true,
      appId: true,
      targetType: true,
      targetId: true,
      targetHash: true,
      parentId: true,
      cidHash: true,
      authorWallet: true,
      cid: true,
      body: true,
      bodyFormat: true,
      signature: true,
      nonce: true,
      client: true,
      commentKind: true,
      agentDid: true,
      signedCreatedAt: true,
      canonicalExtrasJson: true,
      arweaveTxId: true,
      createdAt: true,
    },
  });

  const batches: CommitBatchResult[] = [];
  let processed = 0;

  if (pending.length > 0) {
    const byApp = new Map<string, PendingComment[]>();
    for (const row of pending) {
      const group = byApp.get(row.appId) ?? [];
      group.push(row);
      byApp.set(row.appId, group);
    }

    for (const group of byApp.values()) {
      const subBatches = chunkCommentsByManifestByteBudget(group, MAX_BATCH_MANIFEST_BYTES);
      for (const subBatch of subBatches) {
        const res = await commitAppBatch(subBatch);
        if (res) {
          batches.push(res);
          if (res.status !== "failed") {
            processed += res.leafCount;
          }
        }
      }
    }
  }

  const actionRes = await processPendingActionBatches(limit * 2);

  return {
    processed,
    batches,
    actionsProcessed: actionRes.processed,
    actionBatches: actionRes.batches,
    forceIncluded,
  };
}

/** Backwards-compatible wrapper returning total committed comment count. */
export async function processPendingCommits(limit = 1000): Promise<number> {
  const { processed } = await processPendingCommitsWithDetails(limit);
  return processed;
}
