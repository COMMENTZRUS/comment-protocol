import { Prisma } from "@prisma/client";
import { Connection, Keypair, PublicKey, Transaction } from "@solana/web3.js";
import bs58 from "bs58";
import { prisma } from "@/lib/prisma";
import {
  buildCommitBatchInstruction,
  findAppRegistryPda,
  findCommentBatchPda,
  findConfigPda,
  readAppBatchAuthority,
} from "@/lib/protocol/anchor-instructions";
import { cidToBytes32, hexToBytes32 } from "@/lib/protocol/category";
import { pinJsonObject } from "@/lib/protocol/ipfs";
import {
  batchIdFromCommentIds,
  buildMerkleTree,
  leafHashForComment,
  merkleProofForLeaf,
  type CommentLeafMeta,
} from "@/lib/protocol/merkle";
import { sha256Hex } from "@/lib/protocol/target";

function defaultRpcUrl(): string {
  const configured = process.env.SOLANA_RPC_URL?.trim();
  if (configured) return configured;
  if (process.env.NODE_ENV === "production") {
    return "https://api.mainnet-beta.solana.com";
  }
  return "https://api.devnet.solana.com";
}

function getProgramId(): PublicKey | null {
  const raw = process.env.COMMENT_PROTOCOL_PROGRAM_ID?.trim();
  if (!raw) return null;
  try {
    return new PublicKey(raw);
  } catch {
    return null;
  }
}

function loadCommitterKeypair(): Keypair | null {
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

function treeIdHashForBatch(appId: string, onChainBatchId: bigint): Uint8Array {
  return hexToBytes32(sha256Hex(`batch:${appId}:${onChainBatchId.toString()}`));
}

/** Redact query strings (e.g. `?api-key=...`) from RPC error messages before logging. */
function redactRpcError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw.replace(/(https?:\/\/[^\s?#]+)\?[^\s"'<>]*/gi, "$1?[REDACTED]");
}

type PendingComment = {
  id: string;
  appId: string;
  targetHash: string;
  cidHash: string;
  authorWallet: string;
  cid: string;
};

/** Commits a group of pending comments for one app as a multi-leaf Merkle batch. */
async function commitAppBatch(rows: PendingComment[]): Promise<number> {
  if (rows.length === 0) return 0;

  const candidateIds = rows.map((r) => r.id);
  const claimedRows = await prisma.$queryRaw<Array<{ id: string }>>(
    Prisma.sql`UPDATE "ProtocolComment" SET "commitmentStatus" = 'committing' WHERE "id" IN (${Prisma.join(candidateIds)}) AND "commitmentStatus" = 'pending' RETURNING "id"`,
  );
  if (claimedRows.length === 0) return 0;

  const claimedIdSet = new Set(claimedRows.map((r) => r.id));
  const claimed = rows.filter((r) => claimedIdSet.has(r.id));
  if (claimed.length === 0) return 0;

  const appId = claimed[0].appId;
  const keypair = loadCommitterKeypair();
  const programId = getProgramId();
  const rpc = defaultRpcUrl();

  const sorted = [...claimed].sort((a, b) => a.id.localeCompare(b.id));
  const commentIds = sorted.map((r) => r.id);

  if (!keypair || !programId) {
    await prisma.protocolComment.updateMany({
      where: { id: { in: commentIds }, commitmentStatus: "committing" },
      data: { commitmentStatus: "indexed" },
    });
    return sorted.length;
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

    const manifestLeaves = leafMetas.map((meta, leafIndex) => ({
      leafIndex,
      leafHash: leafBuffers[leafIndex].toString("hex"),
      commentId: meta.id,
      cidHash: meta.cidHash,
      targetHash: meta.targetHash,
      author: meta.author,
    }));

    const { cid: manifestCid, cidHash: manifestCidHash } = await pinJsonObject(
      "comment-protocol-batch-manifest.v1",
      {
        version: 1,
        appId,
        onChainBatchId: onChainBatchId.toString(),
        merkleRoot: merkleRootHex,
        treeIdHash: treeIdHashHex,
        leafCount: sorted.length,
        leaves: manifestLeaves,
      },
    );

    const connection = new Connection(rpc, "confirmed");
    const configPda = findConfigPda(programId);
    const appRegistryPda = findAppRegistryPda(programId, configPda, appId);
    const commentBatchPda = findCommentBatchPda(programId, configPda, appId, onChainBatchId);

    const appAccount = await connection.getAccountInfo(appRegistryPda);
    if (appAccount?.data) {
      const batchAuthority = readAppBatchAuthority(Buffer.from(appAccount.data));
      if (!batchAuthority?.equals(keypair.publicKey)) {
        console.error(
          "[committer] COMMITTER_KEYPAIR must match app default_batch_authority:",
          batchAuthority?.toBase58() ?? "missing",
        );
        await prisma.protocolComment.updateMany({
          where: { id: { in: commentIds }, commitmentStatus: "committing" },
          data: { commitmentStatus: "pending" },
        });
        return 0;
      }
    }

    const existing = await connection.getAccountInfo(commentBatchPda);
    if (existing) {
      const existingData = Buffer.from(existing.data);
      if (!existingData.includes(root)) {
        throw new Error(
          `Existing on-chain CommentBatch PDA ${commentBatchPda.toBase58()} does not match expected merkleRoot`,
        );
      }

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
          solanaBatchPubkey: commentBatchPda.toBase58(),
        },
        update: {},
      });

      for (let i = 0; i < sorted.length; i++) {
        await prisma.protocolComment.update({
          where: { id: sorted[i].id },
          data: {
            commitmentStatus: "committed",
            solanaRecordPubkey: commentBatchPda.toBase58(),
            protocolBatchId: batchRow.id,
            onChainBatchId,
            leafIndex: i,
            leafHash: leafBuffers[i].toString("hex"),
            merkleRoot: merkleRootHex,
            merkleProof: merkleProofForLeaf(layers, i),
          },
        });
      }
      return sorted.length;
    }

    const ix = buildCommitBatchInstruction({
      programId,
      configPda,
      appRegistryPda,
      batchAuthority: keypair.publicKey,
      commentBatchPda,
      batchId: onChainBatchId,
      treeIdHash: treeIdHashForBatch(appId, onChainBatchId),
      merkleRoot: new Uint8Array(root),
      manifestCidHash: cidToBytes32(manifestCidHash),
      leafCount: sorted.length,
    });

    const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash();
    const tx = new Transaction({
      feePayer: keypair.publicKey,
      blockhash,
      lastValidBlockHeight,
    }).add(ix);
    tx.sign(keypair);

    const sig = await connection.sendRawTransaction(tx.serialize(), {
      skipPreflight: false,
    });
    await connection.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, "confirmed");
    const slot = await connection.getSlot("confirmed");

    const batchRow = await prisma.protocolBatch.create({
      data: {
        appId,
        onChainBatchId,
        merkleRoot: merkleRootHex,
        treeIdHash: treeIdHashHex,
        manifestCid,
        manifestCidHash,
        leafCount: sorted.length,
        commitTxSignature: sig,
        solanaBatchPubkey: commentBatchPda.toBase58(),
        onChainSlot: BigInt(slot),
      },
    });

    for (let i = 0; i < sorted.length; i++) {
      await prisma.protocolComment.update({
        where: { id: sorted[i].id },
        data: {
          commitmentStatus: "committed",
          solanaRecordPubkey: commentBatchPda.toBase58(),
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

    return sorted.length;
  } catch (err) {
    console.error("[committer] multi-leaf commit_batch failed for app", appId, redactRpcError(err));
    await prisma.protocolComment.updateMany({
      where: { id: { in: commentIds }, commitmentStatus: "committing" },
      data: { commitmentStatus: "pending" },
    });
    return 0;
  }
}

/**
 * @deprecated Per-comment commits replaced by multi-leaf batching in processPendingCommits.
 */
export async function enqueueCommentCommit(_commentId: string): Promise<void> {
  /* no-op — cron batches pending comments */
}

/** Collect pending comments, group by app, commit multi-leaf Merkle batches. */
export async function processPendingCommits(limit = 100): Promise<number> {
  const pending = await prisma.protocolComment.findMany({
    where: { commitmentStatus: "pending" },
    orderBy: { createdAt: "asc" },
    take: limit,
    select: {
      id: true,
      appId: true,
      targetHash: true,
      cidHash: true,
      authorWallet: true,
      cid: true,
    },
  });

  if (pending.length === 0) return 0;

  const byApp = new Map<string, PendingComment[]>();
  for (const row of pending) {
    const group = byApp.get(row.appId) ?? [];
    group.push(row);
    byApp.set(row.appId, group);
  }

  let committed = 0;
  for (const group of byApp.values()) {
    committed += await commitAppBatch(group);
  }
  return committed;
}
