import { createHash } from "node:crypto";
import { Connection, Keypair, PublicKey, Transaction } from "@solana/web3.js";
import bs58 from "bs58";
import { prisma } from "@/lib/prisma";
import {
  batchIdFromCommentId,
  buildCommitBatchInstruction,
  findAppRegistryPda,
  findCommentBatchPda,
  findConfigPda,
  readAppBatchAuthority,
} from "@/lib/protocol/anchor-instructions";
import { cidToBytes32, hexToBytes32 } from "@/lib/protocol/category";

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

/**
 * Commits an indexed comment via `commit_batch` (single-leaf attestation).
 * Requires COMMITTER_KEYPAIR = app `default_batch_authority` (deployer at register_app).
 */
export async function enqueueCommentCommit(commentId: string): Promise<void> {
  const row = await prisma.protocolComment.findUnique({ where: { id: commentId } });
  if (!row || row.commitmentStatus === "committed") return;

  const keypair = loadCommitterKeypair();
  const programId = getProgramId();
  const rpc = defaultRpcUrl();

  if (!keypair || !programId) {
    await prisma.protocolComment.update({
      where: { id: commentId },
      data: { commitmentStatus: "indexed" },
    });
    return;
  }

  try {
    const connection = new Connection(rpc, "confirmed");
    const configPda = findConfigPda(programId);
    const appRegistryPda = findAppRegistryPda(programId, configPda, row.appId);
    const batchId = batchIdFromCommentId(commentId);
    const commentBatchPda = findCommentBatchPda(programId, configPda, row.appId, batchId);

    const appAccount = await connection.getAccountInfo(appRegistryPda);
    if (appAccount?.data) {
      const batchAuthority = readAppBatchAuthority(Buffer.from(appAccount.data));
      if (!batchAuthority) {
        await prisma.protocolComment.update({
          where: { id: commentId },
          data: { commitmentStatus: "indexed" },
        });
        return;
      }
      if (!batchAuthority.equals(keypair.publicKey)) {
        console.error(
          "[committer] COMMITTER_KEYPAIR must match app default_batch_authority:",
          batchAuthority.toBase58(),
        );
        await prisma.protocolComment.update({
          where: { id: commentId },
          data: { commitmentStatus: "indexed" },
        });
        return;
      }
    }

    const existing = await connection.getAccountInfo(commentBatchPda);
    if (existing) {
      await prisma.protocolComment.update({
        where: { id: commentId },
        data: {
          commitmentStatus: "committed",
          solanaRecordPubkey: commentBatchPda.toBase58(),
        },
      });
      return;
    }

    const targetHashBytes = hexToBytes32(row.targetHash);
    const cidHashBytes = cidToBytes32(row.cidHash);
    const leafHash = createHash("sha256")
      .update(
        JSON.stringify({
          id: commentId,
          appId: row.appId,
          targetHash: row.targetHash,
          cidHash: row.cidHash,
          author: row.authorWallet,
        }),
      )
      .digest();

    const ix = buildCommitBatchInstruction({
      programId,
      configPda,
      appRegistryPda,
      batchAuthority: keypair.publicKey,
      commentBatchPda,
      batchId,
      treeIdHash: targetHashBytes,
      merkleRoot: new Uint8Array(leafHash),
      manifestCidHash: cidHashBytes,
      leafCount: 1,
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

    await prisma.protocolComment.update({
      where: { id: commentId },
      data: {
        commitmentStatus: "committed",
        solanaRecordPubkey: commentBatchPda.toBase58(),
        commitTxSignature: sig,
        onChainSlot: BigInt(slot),
      },
    });
  } catch (err) {
    console.error("[committer] commit_batch failed for", commentId, err);
    await prisma.protocolComment.update({
      where: { id: commentId },
      data: { commitmentStatus: "indexed" },
    });
  }
}

export async function processPendingCommits(limit = 20): Promise<number> {
  const pending = await prisma.protocolComment.findMany({
    where: { commitmentStatus: "pending" },
    orderBy: { createdAt: "asc" },
    take: limit,
    select: { id: true },
  });
  for (const row of pending) {
    await enqueueCommentCommit(row.id);
  }
  return pending.length;
}
