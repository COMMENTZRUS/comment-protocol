import { Prisma } from "@prisma/client";
import {
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import bs58 from "bs58";
import { prisma } from "@/lib/prisma";
import {
  getPrivySolanaServerWallet,
  signAndSendSolanaTxViaPrivy,
} from "@/lib/privy-server-wallets";
import { getSolanaRpcUrl } from "@/lib/solana-json-rpc";
import { isSyntheticCid, pinJsonObject } from "@/lib/protocol/ipfs";
import {
  batchIdFromCommentIds,
  buildMerkleTree,
  leafHashForComment,
  merkleProofForLeaf,
  type CommentLeafMeta,
} from "@/lib/protocol/merkle";
import { sha256Hex } from "@/lib/protocol/target";

/** Canonical SPL Memo Program v2 on Solana Mainnet & Devnet (zero PDA rent). */
export const SOLANA_MEMO_PROGRAM_ID =
  "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";

function loadFallbackCommitterKeypair(): Keypair | null {
  const raw = process.env.COMMITTER_KEYPAIR?.trim();
  if (!raw) return null;
  try {
    if (raw.startsWith("[")) {
      return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(raw) as number[]));
    }
    return Keypair.fromSecretKey(bs58.decode(raw));
  } catch {
    return null;
  }
}

/** Redact query strings (e.g. `?api-key=...`) from RPC error messages before logging. */
function redactRpcError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw.replace(/(https?:\/\/[^\s?#]+)\?[^\s"'<>]*/gi, "$1?[REDACTED]");
}

type PendingComment = {
  id: string;
  appId: string;
  targetType: string;
  targetHash: string;
  parentId: string | null;
  cidHash: string;
  authorWallet: string;
  cid: string;
  createdAt: Date;
};

export type CommitBatchResult = {
  appId: string;
  leafCount: number;
  status: "committed" | "indexed" | "failed";
  onChainBatchId?: string;
  merkleRoot?: string;
  manifestCid?: string;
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
        createdAt: row.createdAt.toISOString(),
      };
    });

    const { cid: manifestCid, cidHash: manifestCidHash } = await pinJsonObject(
      "comment-protocol-batch-manifest.v1",
      {
        version: 1,
        schema: "comment-protocol-batch-manifest.v1",
        anchor: "solana-memo-v2",
        appId,
        onChainBatchId: onChainBatchId.toString(),
        merkleRoot: merkleRootHex,
        treeIdHash: treeIdHashHex,
        leafCount: sorted.length,
        leaves: manifestLeaves,
      },
    );

    const allowSynthetic =
      process.env.PROTOCOL_IPFS_SYNTHETIC_FALLBACK === "true" ||
      process.env.PROTOCOL_IPFS_SYNTHETIC_FALLBACK === "1";
    if (process.env.NODE_ENV === "production" && !allowSynthetic && isSyntheticCid(manifestCid)) {
      throw new Error("Refusing to anchor synthetic manifest CID to Solana in production");
    }

    // Compact UTF-8 Memo payload (~175 bytes, well within Solana's 566-byte Memo limit).
    const memoPayload = JSON.stringify({
      p: "comment-protocol",
      v: 1,
      app: appId,
      b: onChainBatchId.toString(),
      n: sorted.length,
      r: merkleRootHex,
      m: manifestCid,
    });

    const signerPubkey = privyWallet
      ? new PublicKey(privyWallet.address)
      : fallbackKeypair!.publicKey;

    const memoIx = new TransactionInstruction({
      programId: new PublicKey(SOLANA_MEMO_PROGRAM_ID),
      keys: [{ pubkey: signerPubkey, isSigner: true, isWritable: false }],
      data: Buffer.from(memoPayload, "utf8"),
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

    const batchRow = await prisma.protocolBatch.upsert({
      where: { appId_onChainBatchId: { appId, onChainBatchId } },
      create: {
        appId,
        onChainBatchId,
        merkleRoot: merkleRootHex,
        treeIdHash: treeIdHashHex,
        manifestCid,
        manifestCidHash,
        leafCount: sorted.length,
        commitTxSignature: sig,
        solanaBatchPubkey: SOLANA_MEMO_PROGRAM_ID,
        onChainSlot: BigInt(slot),
      },
      update: {
        commitTxSignature: sig,
        solanaBatchPubkey: SOLANA_MEMO_PROGRAM_ID,
        onChainSlot: BigInt(slot),
      },
    });

    for (let i = 0; i < sorted.length; i++) {
      await prisma.protocolComment.update({
        where: { id: sorted[i].id },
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
        },
      });
    }

    return {
      appId,
      leafCount: sorted.length,
      status: "committed",
      onChainBatchId: onChainBatchId.toString(),
      merkleRoot: merkleRootHex,
      manifestCid,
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

/**
 * Collect pending comments, group by app, and anchor each app's Merkle root
 * via a single Solana Memo Program transaction.
 */
export async function processPendingCommitsWithDetails(limit = 1000): Promise<{
  processed: number;
  batches: CommitBatchResult[];
}> {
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
      targetHash: true,
      parentId: true,
      cidHash: true,
      authorWallet: true,
      cid: true,
      createdAt: true,
    },
  });

  if (pending.length === 0) return { processed: 0, batches: [] };

  const byApp = new Map<string, PendingComment[]>();
  for (const row of pending) {
    const group = byApp.get(row.appId) ?? [];
    group.push(row);
    byApp.set(row.appId, group);
  }

  const batches: CommitBatchResult[] = [];
  let processed = 0;
  for (const group of byApp.values()) {
    const res = await commitAppBatch(group);
    if (res) {
      batches.push(res);
      if (res.status !== "failed") {
        processed += res.leafCount;
      }
    }
  }
  return { processed, batches };
}

/** Backwards-compatible wrapper returning total committed comment count. */
export async function processPendingCommits(limit = 1000): Promise<number> {
  const { processed } = await processPendingCommitsWithDetails(limit);
  return processed;
}
