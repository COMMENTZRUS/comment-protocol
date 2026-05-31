import { Connection, Keypair, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import bs58 from "bs58";
import { prisma } from "@/lib/prisma";
import { appIdToBytes32, cidToBytes32, hexToBytes32 } from "@/lib/protocol/category";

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

function findProgramAddress(seeds: (Buffer | Uint8Array)[], programId: PublicKey): PublicKey {
  const [pda] = PublicKey.findProgramAddressSync(seeds, programId);
  return pda;
}

/** MVP committer: records pending commitment metadata; full Anchor CPI when program is deployed. */
export async function enqueueCommentCommit(commentId: string): Promise<void> {
  const row = await prisma.protocolComment.findUnique({ where: { id: commentId } });
  if (!row || row.commitmentStatus === "committed") return;

  const keypair = loadCommitterKeypair();
  const programId = getProgramId();
  const rpc = process.env.SOLANA_RPC_URL?.trim() || "https://api.devnet.solana.com";

  if (!keypair || !programId) {
    await prisma.protocolComment.update({
      where: { id: commentId },
      data: { commitmentStatus: "indexed" },
    });
    return;
  }

  try {
    const connection = new Connection(rpc, "confirmed");
    const appIdBytes = appIdToBytes32(row.appId);
    const targetHashBytes = hexToBytes32(row.targetHash);
    const cidHashBytes = cidToBytes32(row.cidHash);
    const author = new PublicKey(row.authorWallet);

    const recordPda = findProgramAddress(
      [
        Buffer.from("comment"),
        Buffer.from(appIdBytes),
        Buffer.from(targetHashBytes),
        Buffer.from(cidHashBytes),
        author.toBuffer(),
      ],
      programId,
    );

    const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash();
    const tx = new Transaction({
      feePayer: keypair.publicKey,
      blockhash,
      lastValidBlockHeight,
    });

    tx.add(
      SystemProgram.transfer({
        fromPubkey: keypair.publicKey,
        toPubkey: recordPda,
        lamports: 1,
      }),
    );

    tx.sign(keypair);
    const sig = await connection.sendRawTransaction(tx.serialize());
    await connection.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, "confirmed");

    const slot = await connection.getSlot("confirmed");

    await prisma.protocolComment.update({
      where: { id: commentId },
      data: {
        commitmentStatus: "committed",
        solanaRecordPubkey: recordPda.toBase58(),
        commitTxSignature: sig,
        onChainSlot: BigInt(slot),
      },
    });
  } catch (err) {
    console.error("[committer] failed for", commentId, err);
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
