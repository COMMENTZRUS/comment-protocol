import { Prisma } from "@prisma/client";
import {
  SOLANA_MEMO_PROGRAM_ID,
  assertValidSolanaMemo,
  parseSolanaEd25519Keypair,
} from "@ftdp/da-anchor";
import {
  Connection,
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
import { getSolanaRpcUrl } from "@/lib/solana-json-rpc";
import { prependPriorityFeeInstructions } from "@/lib/protocol/solana-priority-fee";
import { redactRpcError } from "@/lib/protocol/rpc";
import { uploadJsonToArweave } from "@/lib/protocol/arweave";
import { isSyntheticCid, pinJsonObject } from "@/lib/protocol/ipfs";
import {
  leafHashForAction,
  type CanonicalActionV1,
} from "@/lib/protocol/canonical-action";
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

  const connection = new Connection(getSolanaRpcUrl(), "confirmed");
  let sig: string;

  if (privyWallet) {
    const tx = new Transaction().add(memoIx);
    sig = await signAndSendSolanaTxViaPrivy(tx, connection);
  } else {
    const { blockhash, lastValidBlockHeight } =
      await connection.getLatestBlockhash("confirmed");
    const tx = new Transaction({
      feePayer: fallbackKeypair!.publicKey,
      blockhash,
      lastValidBlockHeight,
    }).add(memoIx);
    await prependPriorityFeeInstructions(tx, {
      rpcUrl: connection.rpcEndpoint,
      feePayer: fallbackKeypair!.publicKey,
      computeUnitLimit: 100_000,
    });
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

  const slot = await connection.getSlot("confirmed");
  return { sig, slot };
}

function assertNonSyntheticInProd(cid: string, label: string): void {
  const allowSynthetic =
    process.env.PROTOCOL_IPFS_SYNTHETIC_FALLBACK === "true" ||
    process.env.PROTOCOL_IPFS_SYNTHETIC_FALLBACK === "1";
  if (process.env.NODE_ENV === "production" && !allowSynthetic && isSyntheticCid(cid)) {
    throw new Error(`Refusing to anchor synthetic ${label} CID to Solana in production`);
  }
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
  arweaveTxId: string | null;
  createdAt: Date;
};

function hydrateCanonicalComment(
  row: PendingComment,
  blobObj?: Record<string, unknown>,
): Record<string, unknown> {
  if (
    blobObj &&
    blobObj.protocol === "comment-protocol" &&
    blobObj.schema === "comment.v1"
  ) {
    return blobObj;
  }
  return {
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

/**
 * Anchors a group of pending comments for one app as a single RFC-6962 Merkle
 * root via the Solana SPL Memo Program (~0.000005 SOL flat fee, zero PDA rent).
 */
async function commitAppBatch(rows: PendingComment[]): Promise<CommitBatchResult | null> {
  if (rows.length === 0) return null;

  const candidateIds = rows.map((r) => r.id);
  const claimedRows = await prisma.$queryRaw<Array<{ id: string }>>(
    Prisma.sql`UPDATE "ProtocolComment" SET "commitmentStatus" = 'committing' WHERE "id" IN (${Prisma.join(candidateIds)}) AND "commitmentStatus" = 'pending' RETURNING "id"`,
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
      console.warn(
        "[committer] No Solana committer wallet configured (PRIVY_SOLANA_WALLET_ID / COMMITTER_KEYPAIR); marking batch indexed without on-chain anchor for app",
        appId,
      );
    }
    await prisma.protocolComment.updateMany({
      where: { id: { in: commentIds }, commitmentStatus: "committing" },
      data: { commitmentStatus: "indexed" },
    });
    return { appId, leafCount: sorted.length, status: "indexed" };
  }

  try {
    const onChainBatchId = batchIdFromCommentIds(commentIds);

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
    const treeIdHashHex = sha256Hex(`batch:${appId}:${onChainBatchId.toString()}`);

    // Hydrate each comment's canonical signed JSON from ProtocolIpfsBlob (or DB fallback)
    // so the Arweave batch upload is 100% self-contained for Community Indexers.
    const commentCids = Array.from(new Set(sorted.map((r) => r.cid).filter(Boolean)));
    const commentBlobs =
      commentCids.length > 0
        ? await prisma.protocolIpfsBlob.findMany({
            where: { cid: { in: commentCids } },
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

    // Include each comment's real IPFS CID (alongside cidHash) so any third party
    // starting from Solana Memo -> manifestCid -> IPFS can independently fetch,
    // verify Ed25519 signatures, and rebuild the full comment log without Postgres.
    const manifestLeaves = leafMetas.map((meta, leafIndex) => {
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
      };
    });

    const arweaveManifestLeaves = manifestLeaves.map((leaf, leafIndex) => {
      const row = sorted[leafIndex];
      return {
        ...leaf,
        comment: hydrateCanonicalComment(row, commentObjByCid.get(row.cid)),
      };
    });

    const manifestObj = {
      version: 1,
      schema: "comment-protocol-batch-manifest.v1",
      anchor: "solana-memo-v2",
      appId,
      onChainBatchId: onChainBatchId.toString(),
      merkleRoot: merkleRootHex,
      treeIdHash: treeIdHashHex,
      leafCount: sorted.length,
      leaves: manifestLeaves,
    };

    const arweaveManifestObj = {
      ...manifestObj,
      leaves: arweaveManifestLeaves,
    };

    const [{ cid: manifestCid, cidHash: manifestCidHash }, arweaveUpload] =
      await Promise.all([
        pinJsonObject("comment-protocol-batch-manifest.v1", manifestObj),
        uploadJsonToArweave("comment-protocol-batch-manifest.v1", arweaveManifestObj, [
          { name: "Protocol-App", value: appId },
          { name: "Batch-Id", value: onChainBatchId.toString() },
          { name: "Merkle-Root", value: merkleRootHex },
        ]),
      ]);

    assertNonSyntheticInProd(manifestCid, "manifest");
    const arweaveTxId = arweaveUpload?.arweaveTxId ?? null;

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
    const { sig, slot } = anchored;

    const batchRow = await prisma.protocolBatch.upsert({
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
        commitTxSignature: sig,
        solanaBatchPubkey: SOLANA_MEMO_PROGRAM_ID,
        onChainSlot: BigInt(slot),
      },
      update: {
        commitTxSignature: sig,
        solanaBatchPubkey: SOLANA_MEMO_PROGRAM_ID,
        onChainSlot: BigInt(slot),
        ...(arweaveTxId ? { arweaveTxId } : {}),
      },
    });

    await prisma.$transaction(
      sorted.map((row, i) =>
        prisma.protocolComment.update({
          where: { id: row.id },
          data: {
            commitmentStatus: "committed",
            solanaRecordPubkey: SOLANA_MEMO_PROGRAM_ID,
            commitTxSignature: sig,
            onChainSlot: BigInt(slot),
            protocolBatchId: batchRow.id,
            onChainBatchId,
            leafIndex: i,
            leafHash: leafBuffers[i].toString("hex"),
            merkleRoot: merkleRootHex,
            merkleProof: merkleProofForLeaf(layers, i),
            // Preserve any existing per-comment Arweave TX ID (e.g. force-included comment)
            ...(arweaveTxId && !row.arweaveTxId ? { arweaveTxId } : {}),
          },
        }),
      ),
    );

    return {
      appId,
      leafCount: sorted.length,
      status: "committed",
      onChainBatchId: onChainBatchId.toString(),
      merkleRoot: merkleRootHex,
      manifestCid,
      arweaveTxId,
      commitTxSignature: sig,
    };
  } catch (err) {
    const cleanErr = redactRpcError(err);
    console.error("[committer] memo batch anchor failed for app", appId, cleanErr);
    await prisma.protocolComment.updateMany({
      where: { id: { in: commentIds }, commitmentStatus: "committing" },
      data: { commitmentStatus: "pending" },
    });
    return {
      appId,
      leafCount: sorted.length,
      status: "failed",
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

type QueuedActionItem = {
  kind: "vote" | "delete" | "moderation";
  rowId: string;
  appId: string;
  signature: string | null;
  payload: CanonicalActionV1;
};

/**
 * Batch-pins pending signed votes, author deletes, and moderation labels into ONE
 * IPFS JSON bundle per active app and anchors its RFC-6962 Merkle root via SPL Memo v2.
 * Uses atomic `UPDATE ... RETURNING` claims + signature guards so concurrent cron
 * runs never double-anchor and mid-flight vote flips are never clobbered.
 */
export async function processPendingActionBatches(limit = 2000): Promise<{
  processed: number;
  batches: ActionBatchResult[];
}> {
  const staleBefore = new Date(Date.now() - 15 * 60 * 1000);
  await Promise.all([
    prisma.protocolCommentVote.updateMany({
      where: { commitmentStatus: "committing", updatedAt: { lt: staleBefore } },
      data: { commitmentStatus: "pending" },
    }),
    prisma.protocolComment.updateMany({
      where: { deleteCommitmentStatus: "committing", authorDeletedAt: { lt: staleBefore } },
      data: { deleteCommitmentStatus: "pending" },
    }),
    prisma.protocolModerationAction.updateMany({
      where: { commitmentStatus: "committing", createdAt: { lt: staleBefore } },
      data: { commitmentStatus: "pending" },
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

  // Atomically claim candidate rows to prevent concurrent cron double-anchoring
  const claimedVoteIds = new Set<string>();
  if (pendingVotes.length > 0) {
    const ids = pendingVotes.map((v) => v.id);
    const rows = await prisma.$queryRaw<Array<{ id: string }>>(
      Prisma.sql`UPDATE "ProtocolCommentVote" SET "commitmentStatus" = 'committing' WHERE "id" IN (${Prisma.join(ids)}) AND "commitmentStatus" = 'pending' RETURNING "id"`,
    );
    for (const r of rows) claimedVoteIds.add(r.id);
  }
  const claimedDeleteIds = new Set<string>();
  if (pendingDeletes.length > 0) {
    const ids = pendingDeletes.map((d) => d.id);
    const rows = await prisma.$queryRaw<Array<{ id: string }>>(
      Prisma.sql`UPDATE "ProtocolComment" SET "deleteCommitmentStatus" = 'committing' WHERE "id" IN (${Prisma.join(ids)}) AND "deleteCommitmentStatus" = 'pending' RETURNING "id"`,
    );
    for (const r of rows) claimedDeleteIds.add(r.id);
  }
  const claimedModIds = new Set<string>();
  if (pendingMods.length > 0) {
    const ids = pendingMods.map((m) => m.id);
    const rows = await prisma.$queryRaw<Array<{ id: string }>>(
      Prisma.sql`UPDATE "ProtocolModerationAction" SET "commitmentStatus" = 'committing' WHERE "id" IN (${Prisma.join(ids)}) AND "commitmentStatus" = 'pending' RETURNING "id"`,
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
        data: { commitmentStatus: "invalid" },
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
        data: { deleteCommitmentStatus: "invalid" },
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
        data: { commitmentStatus: "invalid" },
      });
    }
  }

  if (byApp.size === 0) return { processed: 0, batches: [] };

  const batches: ActionBatchResult[] = [];
  let processed = 0;

  for (const [appId, items] of byApp.entries()) {
    const sorted = [...items].sort((a, b) =>
      `${a.kind}:${a.rowId}` < `${b.kind}:${b.rowId}`
        ? -1
        : `${a.kind}:${a.rowId}` > `${b.kind}:${b.rowId}`
          ? 1
          : 0,
    );

    const voteIds = sorted.filter((i) => i.kind === "vote").map((i) => i.rowId);
    const deleteIds = sorted.filter((i) => i.kind === "delete").map((i) => i.rowId);
    const modIds = sorted.filter((i) => i.kind === "moderation").map((i) => i.rowId);

    const privyWallet = getPrivySolanaServerWallet();
    const fallbackKeypair = privyWallet ? null : loadFallbackCommitterKeypair();
    if (!privyWallet && !fallbackKeypair) {
      if (voteIds.length > 0) {
        await prisma.protocolCommentVote.updateMany({
          where: { id: { in: voteIds }, commitmentStatus: "committing" },
          data: { commitmentStatus: "indexed" },
        });
      }
      if (deleteIds.length > 0) {
        await prisma.protocolComment.updateMany({
          where: { id: { in: deleteIds }, deleteCommitmentStatus: "committing" },
          data: { deleteCommitmentStatus: "indexed" },
        });
      }
      if (modIds.length > 0) {
        await prisma.protocolModerationAction.updateMany({
          where: { id: { in: modIds }, commitmentStatus: "committing" },
          data: { commitmentStatus: "indexed" },
        });
      }
      batches.push({ appId, actionCount: sorted.length, status: "indexed" });
      processed += sorted.length;
      continue;
    }

    try {
      const leafBuffers = sorted.map((item) => leafHashForAction(item.payload));
      const { root } = buildMerkleTree(leafBuffers);
      const merkleRootHex = root.toString("hex");
      const onChainBatchId = batchIdFromCommentIds(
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

      const [{ cid: bundleCid, cidHash: bundleCidHash }, actionArweave] =
        await Promise.all([
          pinJsonObject("comment-protocol-action-batch.v1", actionBundleObj),
          uploadJsonToArweave("comment-protocol-action-batch.v1", actionBundleObj, [
            { name: "Protocol-App", value: appId },
            { name: "Batch-Id", value: onChainBatchId.toString() },
            { name: "Merkle-Root", value: merkleRootHex },
          ]),
        ]);
      assertNonSyntheticInProd(bundleCid, "action-batch");
      const actionArweaveTxId = actionArweave?.arweaveTxId ?? null;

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

      const batchRow = await prisma.protocolActionBatch.upsert({
        where: { appId_onChainBatchId: { appId, onChainBatchId } },
        create: {
          appId,
          onChainBatchId,
          merkleRoot: merkleRootHex,
          bundleCid,
          bundleCidHash,
          arweaveTxId: actionArweaveTxId,
          actionCount: sorted.length,
          commitTxSignature: anchored.sig,
          solanaBatchPubkey: SOLANA_MEMO_PROGRAM_ID,
          onChainSlot: BigInt(anchored.slot),
        },
        update: {
          commitTxSignature: anchored.sig,
          solanaBatchPubkey: SOLANA_MEMO_PROGRAM_ID,
          onChainSlot: BigInt(anchored.slot),
          ...(actionArweaveTxId ? { arweaveTxId: actionArweaveTxId } : {}),
        },
      });

      for (let i = 0; i < sorted.length; i++) {
        const item = sorted[i];
        const leafHex = leafBuffers[i].toString("hex");
        if (item.kind === "vote") {
          // Guard on signature + committing so mid-flight vote flips stay pending!
          await prisma.protocolCommentVote.updateMany({
            where: {
              id: item.rowId,
              commitmentStatus: "committing",
              ...(item.signature ? { signature: item.signature } : {}),
            },
            data: {
              commitmentStatus: "committed",
              actionBatchId: batchRow.id,
              leafIndex: i,
              leafHash: leafHex,
            },
          });
        } else if (item.kind === "delete") {
          await prisma.protocolComment.updateMany({
            where: {
              id: item.rowId,
              deleteCommitmentStatus: "committing",
            },
            data: {
              deleteCommitmentStatus: "committed",
              deleteActionBatchId: batchRow.id,
            },
          });
        } else {
          await prisma.protocolModerationAction.updateMany({
            where: {
              id: item.rowId,
              commitmentStatus: "committing",
            },
            data: {
              commitmentStatus: "committed",
              actionBatchId: batchRow.id,
              leafIndex: i,
              leafHash: leafHex,
            },
          });
        }
      }

      batches.push({
        appId,
        actionCount: sorted.length,
        status: "committed",
        onChainBatchId: onChainBatchId.toString(),
        merkleRoot: merkleRootHex,
        bundleCid,
        arweaveTxId: actionArweaveTxId,
        commitTxSignature: anchored.sig,
      });
      processed += sorted.length;
    } catch (err) {
      const cleanErr = redactRpcError(err);
      console.error("[committer] action batch anchor failed for app", appId, cleanErr);
      if (voteIds.length > 0) {
        await prisma.protocolCommentVote.updateMany({
          where: { id: { in: voteIds }, commitmentStatus: "committing" },
          data: { commitmentStatus: "pending" },
        });
      }
      if (deleteIds.length > 0) {
        await prisma.protocolComment.updateMany({
          where: { id: { in: deleteIds }, deleteCommitmentStatus: "committing" },
          data: { deleteCommitmentStatus: "pending" },
        });
      }
      if (modIds.length > 0) {
        await prisma.protocolModerationAction.updateMany({
          where: { id: { in: modIds }, commitmentStatus: "committing" },
          data: { commitmentStatus: "pending" },
        });
      }
      batches.push({
        appId,
        actionCount: sorted.length,
        status: "failed",
        error: cleanErr,
      });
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

  const poolHash = sha256Hex(`${input.topicType}:${input.topicKey}`);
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
    pinJsonObject("comment-protocol-tally-receipt.v1", receiptObj),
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

  // Recover any rows stranded in "committing" from an interrupted prior run.
  const staleBefore = new Date(Date.now() - 15 * 60 * 1000);
  await prisma.protocolComment.updateMany({
    where: {
      commitmentStatus: "committing",
      createdAt: { lt: staleBefore },
    },
    data: { commitmentStatus: "pending" },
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
      const res = await commitAppBatch(group);
      if (res) {
        batches.push(res);
        if (res.status !== "failed") {
          processed += res.leafCount;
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
