import {
  Connection,
  PublicKey,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import bs58 from "bs58";
import { prisma } from "@/lib/prisma";
import { getSolanaRpcUrl } from "@/lib/solana-json-rpc";
import { SOLANA_MEMO_PROGRAM_ID } from "@/lib/protocol/committer";
import {
  fetchJsonFromArweave,
  isValidArweaveTxId,
  uploadJsonToArweave,
} from "@/lib/protocol/arweave";
import {
  canonicalActionJson,
  verifySignedVote,
  type CanonicalVoteV1,
} from "@/lib/protocol/canonical-action";
import {
  computeContentAddressedCommentId,
  isContentAddressedCommentId,
} from "@/lib/protocol/canonical-comment";
import type { CanonicalCommentV1 } from "@/lib/protocol/constants";
import { fetchCommentObjectByCid, pinCommentObject } from "@/lib/protocol/ipfs";
import {
  DuplicateCommentError,
  ingestSignedComment,
} from "@/lib/protocol/service";
import { isValidSolanaPubkey, verifyCommentSignature } from "@/lib/protocol/signature";

/**
 * Default permissionless Force-Include Solana inbox address.
 * Including this pubkey as a read-only non-signer key on any SPL Memo v2 Force-Include
 * transaction lets both the official committer cron AND third-party Community Indexers
 * discover all forced comments/votes in O(1) `getSignaturesForAddress` calls.
 */
export const DEFAULT_FORCE_INCLUDE_INBOX =
  "4gABtW8PD8chWvGgW32KxHMPF3L4rv2qqSRUFY96XSet";

const MAX_SOLANA_MEMO_BYTES = 566;
const FORCE_INCLUDE_CURSOR_ID = "solana-mainnet-force-include";
const FORCE_INCLUDE_CLOCK_WINDOW_MS = 7 * 24 * 60 * 60 * 1000; // 7 days for delayed scans

export function getForceIncludeInboxAddress(): string {
  const raw = process.env.FORCE_INCLUDE_INBOX_PUBKEY?.trim();
  if (raw && isValidSolanaPubkey(raw)) return raw;
  return DEFAULT_FORCE_INCLUDE_INBOX;
}

export type ForceIncludeCommentMemoV1 = {
  p: "comment-protocol";
  v: 1;
  t: "fc";
  app: string;
  id: string;
  ar?: string;
  cid?: string;
};

export type ForceIncludeVoteMemoV1 = {
  p: "comment-protocol";
  v: 1;
  t: "fv";
  cid: string; // comment_id
  cch: string; // comment_cid_hash
  val: 1 | -1 | 0;
  w: string; // voter Solana pubkey
  n: string; // nonce
  ts: string; // created_at ISO
  c: string; // client
  s: string; // Ed25519 signature (base58)
};

export type ForceIncludeMemoV1 =
  | ForceIncludeCommentMemoV1
  | ForceIncludeVoteMemoV1;

export function buildForceCommentMemo(params: {
  appId: string;
  commentId: string;
  arweaveTxId?: string | null;
  cid?: string | null;
}): { memo: ForceIncludeCommentMemoV1; memoText: string } {
  const memo: ForceIncludeCommentMemoV1 = {
    p: "comment-protocol",
    v: 1,
    t: "fc",
    app: params.appId || "extension",
    id: params.commentId,
    ...(params.arweaveTxId ? { ar: params.arweaveTxId } : {}),
    ...(params.cid ? { cid: params.cid } : {}),
  };
  const memoText = JSON.stringify(memo);
  if (Buffer.byteLength(memoText, "utf8") > MAX_SOLANA_MEMO_BYTES) {
    throw new Error("Force-include comment memo exceeds Solana 566-byte limit");
  }
  return { memo, memoText };
}

export function buildForceVoteMemo(vote: CanonicalVoteV1): {
  memo: ForceIncludeVoteMemoV1;
  memoText: string;
} {
  const memo: ForceIncludeVoteMemoV1 = {
    p: "comment-protocol",
    v: 1,
    t: "fv",
    cid: vote.comment_id,
    cch: vote.comment_cid_hash,
    val: vote.value,
    w: vote.voter,
    n: vote.nonce,
    ts: vote.created_at,
    c: vote.client,
    s: vote.signature,
  };
  const memoText = JSON.stringify(memo);
  if (Buffer.byteLength(memoText, "utf8") > MAX_SOLANA_MEMO_BYTES) {
    throw new Error("Force-include vote memo exceeds Solana 566-byte limit");
  }
  return { memo, memoText };
}

export function parseForceIncludeMemo(rawText: string): ForceIncludeMemoV1 | null {
  if (!rawText || rawText.length > 1024) return null;
  try {
    const obj = JSON.parse(rawText) as Record<string, unknown>;
    if (obj.p !== "comment-protocol" || obj.v !== 1) return null;
    if (obj.t === "fc") {
      if (
        typeof obj.app !== "string" ||
        typeof obj.id !== "string" ||
        !isContentAddressedCommentId(obj.id)
      ) {
        return null;
      }
      const ar =
        typeof obj.ar === "string" && isValidArweaveTxId(obj.ar)
          ? obj.ar
          : undefined;
      const cid =
        typeof obj.cid === "string" && obj.cid.length >= 16 && obj.cid.length <= 128
          ? obj.cid
          : undefined;
      if (!ar && !cid) return null;
      return {
        p: "comment-protocol",
        v: 1,
        t: "fc",
        app: obj.app,
        id: obj.id,
        ...(ar ? { ar } : {}),
        ...(cid ? { cid } : {}),
      };
    }
    if (obj.t === "fv") {
      if (
        typeof obj.cid !== "string" ||
        typeof obj.cch !== "string" ||
        (obj.val !== 1 && obj.val !== -1 && obj.val !== 0) ||
        typeof obj.w !== "string" ||
        typeof obj.n !== "string" ||
        typeof obj.ts !== "string" ||
        typeof obj.c !== "string" ||
        typeof obj.s !== "string"
      ) {
        return null;
      }
      return {
        p: "comment-protocol",
        v: 1,
        t: "fv",
        cid: obj.cid,
        cch: obj.cch,
        val: obj.val,
        w: obj.w,
        n: obj.n,
        ts: obj.ts,
        c: obj.c,
        s: obj.s,
      };
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Prepares a ready-to-sign Solana SPL Memo v2 Force-Include payload (and optional
 * unsigned serialized Transaction if `feePayer` is provided) for a signed comment or vote.
 */
export async function prepareForceIncludePayload(params: {
  kind: "comment" | "vote";
  appId?: string;
  comment?: CanonicalCommentV1;
  vote?: CanonicalVoteV1;
  feePayer?: string | null;
}): Promise<{
  kind: "comment" | "vote";
  memoProgramId: string;
  inboxAddress: string;
  memoText: string;
  memoBytes: number;
  commentId?: string;
  arweaveTxId?: string | null;
  cid?: string | null;
  unsignedTxBase64?: string | null;
}> {
  const inboxAddress = getForceIncludeInboxAddress();
  let memoText: string;
  let commentId: string | undefined;
  let arweaveTxId: string | null = null;
  let cid: string | null = null;

  if (params.kind === "comment") {
    if (!params.comment) throw new Error("Missing signed comment payload");
    if (!verifyCommentSignature(params.comment)) {
      throw new Error("Invalid Ed25519 comment signature");
    }
    commentId = computeContentAddressedCommentId(params.comment);
    const [pinned, arUploaded] = await Promise.all([
      pinCommentObject(params.comment),
      uploadJsonToArweave(
        "comment-protocol-force-comment.v1",
        params.comment as unknown as Record<string, unknown>,
        [
          { name: "Protocol-App", value: params.appId || "extension" },
          { name: "Comment-Id", value: commentId },
          { name: "Target-Hash", value: params.comment.target_hash },
        ],
      ),
    ]);
    cid = pinned.cid;
    arweaveTxId = arUploaded?.arweaveTxId ?? null;
    memoText = buildForceCommentMemo({
      appId: params.appId || "extension",
      commentId,
      arweaveTxId,
      cid,
    }).memoText;
  } else {
    if (!params.vote) throw new Error("Missing signed vote payload");
    if (!verifySignedVote(params.vote)) {
      throw new Error("Invalid Ed25519 vote signature");
    }
    memoText = buildForceVoteMemo(params.vote).memoText;
  }

  let unsignedTxBase64: string | null = null;
  if (params.feePayer && isValidSolanaPubkey(params.feePayer)) {
    try {
      const connection = new Connection(getSolanaRpcUrl(), "confirmed");
      const { blockhash } = await connection.getLatestBlockhash("confirmed");
      const payerKey = new PublicKey(params.feePayer);
      const inboxKey = new PublicKey(inboxAddress);
      const keys = [{ pubkey: payerKey, isSigner: true, isWritable: false }];
      if (!inboxKey.equals(payerKey)) {
        keys.push({ pubkey: inboxKey, isSigner: false, isWritable: false });
      }
      const ix = new TransactionInstruction({
        programId: new PublicKey(SOLANA_MEMO_PROGRAM_ID),
        keys,
        data: Buffer.from(memoText, "utf8"),
      });
      const tx = new Transaction({ feePayer: payerKey, recentBlockhash: blockhash }).add(
        ix,
      );
      unsignedTxBase64 = tx
        .serialize({ requireAllSignatures: false, verifySignatures: false })
        .toString("base64");
    } catch {
      unsignedTxBase64 = null;
    }
  }

  return {
    kind: params.kind,
    memoProgramId: SOLANA_MEMO_PROGRAM_ID,
    inboxAddress,
    memoText,
    memoBytes: Buffer.byteLength(memoText, "utf8"),
    ...(commentId ? { commentId } : {}),
    arweaveTxId,
    cid,
    unsignedTxBase64,
  };
}

function extractMemoStringsFromTx(
  tx: Awaited<ReturnType<Connection["getTransaction"]>>,
): string[] {
  if (!tx || !tx.transaction?.message) return [];
  const out: string[] = [];
  const msg = tx.transaction.message;
  const accountKeys = msg.getAccountKeys().staticAccountKeys;
  const compiledIxs = msg.compiledInstructions;

  for (const ix of compiledIxs) {
    const progKey = accountKeys[ix.programIdIndex];
    if (!progKey || progKey.toBase58() !== SOLANA_MEMO_PROGRAM_ID) continue;
    try {
      const bytes =
        ix.data instanceof Uint8Array
          ? ix.data
          : typeof ix.data === "string"
            ? bs58.decode(ix.data)
            : Buffer.from(ix.data);
      const text = Buffer.from(bytes).toString("utf8").trim();
      if (text) out.push(text);
    } catch {
      /* ignore non-utf8 memo */
    }
  }
  return out;
}

export type ForceIncludeIngestResult = {
  txSignature: string;
  slot: number;
  ingestedComments: string[];
  ingestedVotes: string[];
  skipped: number;
};

async function ensureUserForForceWallet(wallet: string): Promise<string> {
  const existing = await prisma.user.findUnique({
    where: { walletAddress: wallet },
    select: { id: true },
  });
  if (existing) return existing.id;

  const syntheticPrivyDid = `did:solana:force:${wallet}`;
  const upserted = await prisma.user.upsert({
    where: { privyDid: syntheticPrivyDid },
    create: {
      privyDid: syntheticPrivyDid,
      walletAddress: wallet,
    },
    update: {},
    select: { id: true },
  });
  return upserted.id;
}

/**
 * Fetches a confirmed Solana transaction by signature, verifies any Comment Protocol
 * Force-Include SPL Memo v2 payloads (`t: "fc"` or `t: "fv"`), and ingests them
 * directly into Postgres with `source: "solana_force_include"`.
 */
export async function ingestForceIncludeTxSignature(
  txSignature: string,
): Promise<ForceIncludeIngestResult> {
  const trimmedSig = txSignature.trim();
  if (!/^[1-9A-HJ-NP-Za-km-z]{64,96}$/.test(trimmedSig)) {
    throw new Error("Invalid Solana transaction signature");
  }

  const connection = new Connection(getSolanaRpcUrl(), "confirmed");
  const tx = await connection.getTransaction(trimmedSig, {
    commitment: "confirmed",
    maxSupportedTransactionVersion: 0,
  });

  if (!tx) {
    throw new Error("Solana transaction not found or not yet confirmed");
  }
  if (tx.meta?.err) {
    throw new Error("Solana transaction failed on-chain");
  }

  const memoStrings = extractMemoStringsFromTx(tx);
  const ingestedComments: string[] = [];
  const ingestedVotes: string[] = [];
  let skipped = 0;

  for (const raw of memoStrings) {
    const parsed = parseForceIncludeMemo(raw);
    if (!parsed) {
      skipped += 1;
      continue;
    }

    if (parsed.t === "fc") {
      let commentObj: CanonicalCommentV1 | null = null;
      if (parsed.ar) {
        commentObj = await fetchJsonFromArweave<CanonicalCommentV1>(parsed.ar);
      }
      if (!commentObj && parsed.cid) {
        commentObj = (await fetchCommentObjectByCid(
          parsed.cid,
        )) as CanonicalCommentV1 | null;
      }
      if (!commentObj) {
        skipped += 1;
        continue;
      }
      const computedId = computeContentAddressedCommentId(commentObj);
      if (computedId !== parsed.id) {
        skipped += 1;
        continue;
      }
      const userId = await ensureUserForForceWallet(commentObj.author);
      try {
        const res = await ingestSignedComment(commentObj, {
          appId: parsed.app,
          userId,
          verifiedExtPubkey: commentObj.author,
          parentProtocolId: commentObj.parent ?? null,
          maxClockSkewMs: FORCE_INCLUDE_CLOCK_WINDOW_MS,
          source: "solana_force_include",
          forceIncludeTxSig: trimmedSig,
          arweaveTxId: parsed.ar ?? null,
        });
        ingestedComments.push(res.id);
      } catch (err) {
        if (err instanceof DuplicateCommentError) {
          skipped += 1;
        } else {
          throw err;
        }
      }
    } else if (parsed.t === "fv") {
      const vote: CanonicalVoteV1 = {
        protocol: "comment-protocol",
        schema: "vote.v1",
        voter: parsed.w,
        comment_id: parsed.cid,
        comment_cid_hash: parsed.cch,
        value: parsed.val,
        created_at: parsed.ts,
        nonce: parsed.n,
        client: parsed.c,
        signature: parsed.s,
      };
      if (!verifySignedVote(vote)) {
        skipped += 1;
        continue;
      }
      const comment = await prisma.protocolComment.findUnique({
        where: { id: vote.comment_id },
        select: { id: true, cidHash: true, authorWallet: true, hidden: true },
      });
      if (
        !comment ||
        comment.hidden ||
        comment.cidHash !== vote.comment_cid_hash ||
        comment.authorWallet === vote.voter
      ) {
        skipped += 1;
        continue;
      }

      const voterUserId = await ensureUserForForceWallet(vote.voter);
      const signedJson = canonicalActionJson(vote);

      await prisma.$transaction(async (txDb) => {
        const existing = await txDb.protocolCommentVote.findUnique({
          where: {
            userId_commentId: { userId: voterUserId, commentId: comment.id },
          },
        });

        const nextVal = vote.value;
        const prevVal = existing ? existing.value : 0;
        const scoreDelta = nextVal - prevVal;
        const upDelta = (nextVal === 1 ? 1 : 0) - (prevVal === 1 ? 1 : 0);
        const downDelta = (nextVal === -1 ? 1 : 0) - (prevVal === -1 ? 1 : 0);

        if (existing) {
          await txDb.protocolCommentVote.update({
            where: { id: existing.id },
            data: {
              voteType: nextVal === -1 ? "down" : "up",
              value: nextVal,
              voterWallet: vote.voter,
              signedPayloadJson: signedJson,
              signature: vote.signature,
              nonce: vote.nonce,
              commitmentStatus: "pending",
              source: "solana_force_include",
              forceIncludeTxSig: trimmedSig,
            },
          });
        } else if (nextVal !== 0) {
          await txDb.protocolCommentVote.create({
            data: {
              userId: voterUserId,
              commentId: comment.id,
              voteType: nextVal === -1 ? "down" : "up",
              value: nextVal,
              voterWallet: vote.voter,
              signedPayloadJson: signedJson,
              signature: vote.signature,
              nonce: vote.nonce,
              commitmentStatus: "pending",
              source: "solana_force_include",
              forceIncludeTxSig: trimmedSig,
            },
          });
        }

        if (scoreDelta !== 0 || upDelta !== 0 || downDelta !== 0) {
          await txDb.protocolComment.update({
            where: { id: comment.id },
            data: {
              score: { increment: scoreDelta },
              upvotes: { increment: upDelta },
              downvotes: { increment: downDelta },
            },
          });
        }
      });

      ingestedVotes.push(`${vote.voter}:${vote.comment_id}`);
    }
  }

  return {
    txSignature: trimmedSig,
    slot: tx.slot,
    ingestedComments,
    ingestedVotes,
    skipped,
  };
}

/**
 * Scans recent Solana transactions referencing `FORCE_INCLUDE_INBOX_PUBKEY` since the
 * last stored cursor, automatically ingesting any valid forced comments or votes.
 * Designed to run safely inside `/api/cron/committer`.
 */
export async function scanRecentForceIncludeMemos(limit = 25): Promise<{
  scanned: number;
  ingestedComments: number;
  ingestedVotes: number;
}> {
  if (process.env.FORCE_INCLUDE_SCAN_ENABLED === "false") {
    return { scanned: 0, ingestedComments: 0, ingestedVotes: 0 };
  }

  const inbox = new PublicKey(getForceIncludeInboxAddress());
  const cursor = await prisma.protocolForceIncludeCursor.findUnique({
    where: { id: FORCE_INCLUDE_CURSOR_ID },
  });

  const connection = new Connection(getSolanaRpcUrl(), "confirmed");
  const sigs = await connection.getSignaturesForAddress(inbox, {
    limit: Math.max(1, Math.min(50, limit)),
    ...(cursor?.lastScannedTxSig ? { until: cursor.lastScannedTxSig } : {}),
  });

  if (sigs.length === 0) {
    return { scanned: 0, ingestedComments: 0, ingestedVotes: 0 };
  }

  let ingestedComments = 0;
  let ingestedVotes = 0;

  // Process oldest -> newest so replies after parent comments ingest in order
  const chronological = [...sigs].reverse();
  for (const info of chronological) {
    if (info.err) continue;
    try {
      const res = await ingestForceIncludeTxSignature(info.signature);
      ingestedComments += res.ingestedComments.length;
      ingestedVotes += res.ingestedVotes.length;
    } catch {
      /* non-force-include tx or already processed */
    }
  }

  await prisma.protocolForceIncludeCursor.upsert({
    where: { id: FORCE_INCLUDE_CURSOR_ID },
    create: {
      id: FORCE_INCLUDE_CURSOR_ID,
      lastScannedTxSig: sigs[0].signature,
      lastScannedAt: new Date(),
    },
    update: {
      lastScannedTxSig: sigs[0].signature,
      lastScannedAt: new Date(),
    },
  });

  return {
    scanned: chronological.length,
    ingestedComments,
    ingestedVotes,
  };
}
