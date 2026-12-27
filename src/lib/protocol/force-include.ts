import { Prisma } from "@prisma/client";
import {
  type ConfirmedSignatureInfo,
  Connection,
  PublicKey,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import bs58 from "bs58";
import { prisma } from "@/lib/prisma";
import { getSolanaRpcUrl } from "@/lib/solana-json-rpc";
import {
  MAX_PRIORITY_FEE_MICRO_LAMPORTS,
  prependPriorityFeeInstructions,
} from "@/lib/protocol/solana-priority-fee";
import { SOLANA_MEMO_PROGRAM_ID } from "@/lib/protocol/committer";
import {
  fetchJsonFromArweaveDetailed,
  isValidArweaveTxId,
  uploadJsonToArweave,
} from "@/lib/protocol/arweave";
import {
  categoryTagFromTargetId,
  PRIVATE_TOPNEWS_BOARDS,
  resolveTopNewsBoardInfo,
} from "@/lib/protocol/category";
import {
  canonicalActionJson,
  compareRfc3339Utc,
  parseSignedVote,
  parseStrictRfc3339Utc,
  verifySignedVote,
  type CanonicalVoteV1,
} from "@/lib/protocol/canonical-action";
import {
  computeContentAddressedCommentId,
  isContentAddressedCommentId,
} from "@/lib/protocol/canonical-comment";
import {
  MAX_BODY_LENGTH,
  MAX_COMMENT_JSON_BYTES,
  type CanonicalCommentV1,
} from "@/lib/protocol/constants";
import { fetchCommentObjectByCidDetailed, pinCommentObject } from "@/lib/protocol/ipfs";
import {
  DuplicateCommentError,
  ingestSignedComment,
  parseCanonicalComment,
  PermanentValidationError,
  SAFE_INGEST_ERRORS,
  WalletOwnershipError,
} from "@/lib/protocol/service";
import { isValidSolanaPubkey, verifyCommentSignature } from "@/lib/protocol/signature";
import { targetHash } from "@/lib/protocol/target";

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
const FORCE_INCLUDE_RETRY_PREFIX = "force-include-retry:";
const MAX_FORCE_INCLUDE_RETRIES = 3;
const FORCE_INCLUDE_CLOCK_WINDOW_MS = 7 * 24 * 60 * 60 * 1000; // 7 days for delayed scans
const FORCE_INCLUDE_SCAN_PAGE_LIMIT = 100;
const FORCE_INCLUDE_SCAN_MAX_PAGES = 5;
const FORCE_INCLUDE_SCAN_MAX_TXS = FORCE_INCLUDE_SCAN_PAGE_LIMIT * FORCE_INCLUDE_SCAN_MAX_PAGES;

const inMemoryRetryCounts = new Map<string, number>();

async function incrementForceIncludeRetryCount(txSig: string): Promise<number> {
  const retryId = `${FORCE_INCLUDE_RETRY_PREFIX}${txSig}`;
  const memNext = (inMemoryRetryCounts.get(txSig) ?? 0) + 1;
  try {
    const existing = await prisma.protocolForceIncludeCursor.findUnique({
      where: { id: retryId },
    });
    const prev = existing?.lastScannedTxSig ? Number(existing.lastScannedTxSig) : 0;
    const next = (Number.isFinite(prev) && prev > 0 ? prev : 0) + 1;
    await prisma.protocolForceIncludeCursor.upsert({
      where: { id: retryId },
      create: {
        id: retryId,
        lastScannedTxSig: String(next),
        lastScannedAt: new Date(),
      },
      update: {
        lastScannedTxSig: String(next),
        lastScannedAt: new Date(),
      },
    });
    inMemoryRetryCounts.set(txSig, next);
    return next;
  } catch {
    inMemoryRetryCounts.set(txSig, memNext);
    return memNext;
  }
}

async function clearForceIncludeRetryCount(txSig: string): Promise<void> {
  inMemoryRetryCounts.delete(txSig);
  try {
    await prisma.protocolForceIncludeCursor.deleteMany({
      where: { id: `${FORCE_INCLUDE_RETRY_PREFIX}${txSig}` },
    });
  } catch {
    /* ignore */
  }
}
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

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
  comment?: CanonicalCommentV1 | unknown;
  vote?: CanonicalVoteV1 | unknown;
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
    const comment = parseCanonicalComment(params.comment);
    if (!comment) {
      throw new Error("Invalid canonical comment payload");
    }
    if (!isValidSolanaPubkey(comment.author)) {
      throw new Error("Invalid author wallet");
    }
    if (comment.body.length === 0 || comment.body.length > MAX_BODY_LENGTH) {
      throw new Error(`Body must be 1–${MAX_BODY_LENGTH} characters`);
    }
    const parsedCreated = parseStrictRfc3339Utc(comment.created_at);
    if (
      !parsedCreated ||
      Math.abs(Date.now() - parsedCreated.epochMs) > FORCE_INCLUDE_CLOCK_WINDOW_MS
    ) {
      throw new Error("Comment timestamp outside allowed window");
    }
    const expectedTargetHash = targetHash(comment.target.type, comment.target.id);
    if (comment.target_hash !== expectedTargetHash) {
      throw new Error("target_hash mismatch");
    }
    if (!verifyCommentSignature(comment)) {
      throw new Error("Invalid Ed25519 comment signature");
    }

    // H-13: Reject private TopNews boards (`a-rich-mans-news`) unconditionally for ALL url
    // targets regardless of `appId`, BEFORE pinning to public IPFS or uploading to Arweave.
    if (comment.target.type === "url") {
      const urlCategoryTag = categoryTagFromTargetId(comment.target.id);
      const urlBoardInfo = urlCategoryTag ? resolveTopNewsBoardInfo(urlCategoryTag) : null;
      if (
        (urlCategoryTag && PRIVATE_TOPNEWS_BOARDS.has(urlCategoryTag.toLowerCase())) ||
        (urlBoardInfo && PRIVATE_TOPNEWS_BOARDS.has(urlBoardInfo.slug))
      ) {
        throw new Error("Private board comments are not permitted on public protocol");
      }
    }

    const appId = (params.appId || "extension").trim();
    if (!appId || appId.length > 64 || CONTROL_CHAR_RE.test(appId)) {
      throw new Error("Invalid appId");
    }
    const app = await prisma.protocolApp.findUnique({
      where: { id: appId },
      select: { id: true },
    });
    if (!app) {
      throw new Error("Unknown appId");
    }

    commentId = computeContentAddressedCommentId(comment);

    // Dry-run 566-byte Solana Memo limit BEFORE uploading to Pinata/Arweave
    buildForceCommentMemo({
      appId,
      commentId,
      arweaveTxId: "A".repeat(43),
      cid: "b".repeat(64),
    });

    const [pinned, arUploaded] = await Promise.all([
      pinCommentObject(comment),
      uploadJsonToArweave(
        "comment-protocol-force-comment.v1",
        comment as unknown as Record<string, unknown>,
        [
          { name: "Protocol-App", value: appId },
          { name: "Comment-Id", value: commentId },
          { name: "Target-Hash", value: comment.target_hash },
        ],
      ),
    ]);
    cid = pinned.cid;
    arweaveTxId = arUploaded?.arweaveTxId ?? null;
    memoText = buildForceCommentMemo({
      appId,
      commentId,
      arweaveTxId,
      cid,
    }).memoText;
  } else {
    if (!params.vote) throw new Error("Missing signed vote payload");
    const vote = parseSignedVote(params.vote);
    if (!vote) {
      throw new Error("Invalid signed vote payload");
    }
    if (!isValidSolanaPubkey(vote.voter)) {
      throw new Error("Invalid voter wallet");
    }
    const parsedVoteTs = parseStrictRfc3339Utc(vote.created_at);
    if (
      !parsedVoteTs ||
      Math.abs(Date.now() - parsedVoteTs.epochMs) > FORCE_INCLUDE_CLOCK_WINDOW_MS
    ) {
      throw new Error("Vote timestamp outside allowed window");
    }
    if (!verifySignedVote(vote)) {
      throw new Error("Invalid Ed25519 vote signature");
    }
    memoText = buildForceVoteMemo(vote).memoText;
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
      await prependPriorityFeeInstructions(tx, {
        rpcUrl: connection.rpcEndpoint,
        feePayer: payerKey,
        computeUnitLimit: 100_000,
        maxMicroLamports: MAX_PRIORITY_FEE_MICRO_LAMPORTS,
      });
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

function decodeMemoInstructionData(data: unknown): string | null {
  try {
    let bytes: Uint8Array;
    if (data instanceof Uint8Array) {
      bytes = data;
    } else if (typeof data === "string") {
      bytes = bs58.decode(data);
    } else if (Array.isArray(data)) {
      bytes = Uint8Array.from(data as number[]);
    } else {
      return null;
    }
    const text = Buffer.from(bytes).toString("utf8").trim();
    return text || null;
  } catch {
    return null;
  }
}

function extractMemoStringsFromTx(
  tx: Awaited<ReturnType<Connection["getTransaction"]>>,
): string[] {
  if (!tx || !tx.transaction?.message) return [];
  const out: string[] = [];
  const msg = tx.transaction.message;

  let accountKeys: ReturnType<typeof msg.getAccountKeys>;
  try {
    accountKeys = msg.getAccountKeys({
      accountKeysFromLookups: tx.meta?.loadedAddresses,
    });
  } catch {
    return [];
  }

  const innerByIndex = new Map<number, Array<{ programIdIndex: number; data: unknown }>>();
  for (const group of tx.meta?.innerInstructions ?? []) {
    const existing = innerByIndex.get(group.index) ?? [];
    for (const innerIx of group.instructions ?? []) {
      existing.push(innerIx);
    }
    innerByIndex.set(group.index, existing);
  }

  const pushIfMemo = (programIdIndex: number, data: unknown) => {
    const progKey = accountKeys.get(programIdIndex);
    if (!progKey || progKey.toBase58() !== SOLANA_MEMO_PROGRAM_ID) return;
    const text = decodeMemoInstructionData(data);
    if (text) out.push(text);
  };

  const compiledIxs = msg.compiledInstructions;
  const visitedInner = new Set<number>();
  for (let i = 0; i < compiledIxs.length; i += 1) {
    const ix = compiledIxs[i];
    pushIfMemo(ix.programIdIndex, ix.data);
    const inners = innerByIndex.get(i);
    if (inners) {
      visitedInner.add(i);
      for (const innerIx of inners) {
        pushIfMemo(innerIx.programIdIndex, innerIx.data);
      }
    }
  }

  // Defensively capture any inner instruction groups whose index did not match
  for (const [idx, inners] of innerByIndex.entries()) {
    if (visitedInner.has(idx)) continue;
    for (const innerIx of inners) {
      pushIfMemo(innerIx.programIdIndex, innerIx.data);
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
  transientFailures?: number;
};

async function ensureUserForForceWallet(wallet: string): Promise<string> {
  const existing = await prisma.user.findUnique({
    where: { walletAddress: wallet },
    select: { id: true },
  });
  if (existing) return existing.id;

  const syntheticPrivyDid = `did:solana:force:${wallet}`;
  try {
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
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      const raced = await prisma.user.findUnique({
        where: { walletAddress: wallet },
        select: { id: true },
      });
      if (raced) return raced.id;
    }
    throw err;
  }
}

export function isPermanentMemoValidationError(err: unknown): boolean {
  if (
    err instanceof DuplicateCommentError ||
    err instanceof WalletOwnershipError ||
    err instanceof PermanentValidationError
  ) {
    return true;
  }
  if (!(err instanceof Error)) return false;
  if (err.name === "WalletOwnershipError" || err.name === "DuplicateCommentError") {
    return true;
  }
  const msg = err.message;
  if (SAFE_INGEST_ERRORS.has(msg)) return true;
  return (
    msg.includes("Unsupported comment schema") ||
    msg.includes("Invalid author wallet") ||
    msg.includes("Invalid URL target") ||
    msg.includes("Target ID must be normalized") ||
    msg.includes("Invalid TopNews target URL") ||
    msg.includes("Private board comments are not permitted on public protocol") ||
    msg.includes("Headline root cannot be a reply") ||
    msg.includes("Headline root comments are not permitted via force-include") ||
    msg.includes("Authentication required for TopNews headline root") ||
    msg.includes("Invalid headline attestation") ||
    msg.includes("Headline root comment already exists") ||
    msg.includes("Authenticated user does not own author wallet") ||
    msg.includes("Authenticated user not found") ||
    msg.includes("Body must be") ||
    msg.includes("Comment timestamp outside allowed window") ||
    msg.includes("parentId mismatch") ||
    msg.includes("target_hash mismatch") ||
    msg.includes("Invalid signature") ||
    msg.includes("Unknown appId") ||
    msg.includes("Thread gate denied") ||
    msg.startsWith("Minimum ") ||
    msg.startsWith("Requires ") ||
    msg.includes("agent_did required") ||
    msg.includes("Agent comments not allowed") ||
    msg.includes("Invalid comment_kind") ||
    msg.includes("Parent comment not found") ||
    msg.includes("CID hash mismatch") ||
    msg.includes("Duplicate comment")
  );
}

/**
 * Fetches a confirmed/finalized Solana transaction by signature, verifies any Comment Protocol
 * Force-Include SPL Memo v2 payloads (`t: "fc"` or `t: "fv"`), and ingests them
 * directly into Postgres with `source: "solana_force_include"`.
 */
export async function ingestForceIncludeTxSignature(
  txSignature: string,
  opts?: { commitment?: "confirmed" | "finalized" },
): Promise<ForceIncludeIngestResult> {
  const trimmedSig = txSignature.trim();
  if (!/^[1-9A-HJ-NP-Za-km-z]{64,96}$/.test(trimmedSig)) {
    throw new Error("Invalid Solana transaction signature");
  }

  const commitment = opts?.commitment ?? "confirmed";
  const connection = new Connection(getSolanaRpcUrl(), commitment);
  const tx = await connection.getTransaction(trimmedSig, {
    commitment,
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
  let transientFailures = 0;

  // H-12: Skip memos older than FORCE_INCLUDE_CLOCK_WINDOW_MS BEFORE any DA fetch so
  // expired historical txs can never stall the force-include scanner.
  if (
    typeof tx.blockTime === "number" &&
    Number.isFinite(tx.blockTime) &&
    Date.now() - tx.blockTime * 1000 > FORCE_INCLUDE_CLOCK_WINDOW_MS
  ) {
    return {
      txSignature: trimmedSig,
      slot: tx.slot,
      ingestedComments,
      ingestedVotes,
      skipped: memoStrings.length,
      transientFailures: 0,
    };
  }

  for (const raw of memoStrings) {
    try {
      const parsed = parseForceIncludeMemo(raw);
      if (!parsed) {
        skipped += 1;
        continue;
      }

      if (parsed.t === "fc") {
        let rawObj: unknown = null;
        let sawTransientDaError = false;
        if (parsed.ar) {
          const arRes = await fetchJsonFromArweaveDetailed<unknown>(
            parsed.ar,
            MAX_COMMENT_JSON_BYTES,
          );
          if (arRes.status === "ok") {
            rawObj = arRes.data;
          } else if (arRes.status === "transient_error") {
            sawTransientDaError = true;
          }
        }
        if (!rawObj && parsed.cid) {
          const ipfsRes = await fetchCommentObjectByCidDetailed(parsed.cid);
          if (ipfsRes.status === "ok") {
            rawObj = ipfsRes.data;
          } else if (ipfsRes.status === "transient_error") {
            sawTransientDaError = true;
          }
        }
        if (!rawObj) {
          // H-12: Only count genuine transient 429/5xx/network errors as transientFailures.
          // Permanent 400/404/410 or malformed payloads are skipped cleanly without stalling.
          if (sawTransientDaError) {
            transientFailures += 1;
          }
          skipped += 1;
          continue;
        }

        const commentObj = parseCanonicalComment(rawObj);
        if (!commentObj) {
          skipped += 1;
          continue;
        }
        if (
          !isValidSolanaPubkey(commentObj.author) ||
          commentObj.body.length === 0 ||
          commentObj.body.length > MAX_BODY_LENGTH
        ) {
          skipped += 1;
          continue;
        }
        const parsedCommentTs = parseStrictRfc3339Utc(commentObj.created_at);
        if (
          !parsedCommentTs ||
          Math.abs(Date.now() - parsedCommentTs.epochMs) > FORCE_INCLUDE_CLOCK_WINDOW_MS
        ) {
          skipped += 1;
          continue;
        }
        if (
          commentObj.target_hash !==
          targetHash(commentObj.target.type, commentObj.target.id)
        ) {
          skipped += 1;
          continue;
        }
        if (!verifyCommentSignature(commentObj)) {
          skipped += 1;
          continue;
        }
        const computedId = computeContentAddressedCommentId(commentObj);
        if (computedId !== parsed.id) {
          skipped += 1;
          continue;
        }
        const app = await prisma.protocolApp.findUnique({
          where: { id: parsed.app },
          select: { id: true },
        });
        if (!app) {
          skipped += 1;
          continue;
        }

        const userId = await ensureUserForForceWallet(commentObj.author);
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
      } else if (parsed.t === "fv") {
        const vote = parseSignedVote({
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
        });
        if (!vote || !isValidSolanaPubkey(vote.voter)) {
          skipped += 1;
          continue;
        }
        const parsedVoteTs = parseStrictRfc3339Utc(vote.created_at);
        if (
          !parsedVoteTs ||
          Math.abs(Date.now() - parsedVoteTs.epochMs) > FORCE_INCLUDE_CLOCK_WINDOW_MS
        ) {
          skipped += 1;
          continue;
        }
        const voteTs = parsedVoteTs.epochMs;
        if (!verifySignedVote(vote)) {
          skipped += 1;
          continue;
        }
        const comment = await prisma.protocolComment.findUnique({
          where: { id: vote.comment_id },
          select: {
            id: true,
            userId: true,
            cidHash: true,
            authorWallet: true,
            hidden: true,
            authorDeletedAt: true,
            user: { select: { walletAddress: true } },
          },
        });
        if (
          !comment ||
          comment.hidden ||
          comment.authorDeletedAt !== null ||
          comment.cidHash !== vote.comment_cid_hash ||
          comment.authorWallet === vote.voter ||
          comment.user?.walletAddress === vote.voter
        ) {
          skipped += 1;
          continue;
        }

        const voterUserId = await ensureUserForForceWallet(vote.voter);
        // M-12: Reject self-votes when comment.userId matches voterUserId (blocks delegated-session self-votes).
        if (comment.userId !== null && comment.userId === voterUserId) {
          skipped += 1;
          continue;
        }
        const signedJson = canonicalActionJson(vote);

        const applied = await prisma.$transaction(async (txDb) => {
          const existing = await txDb.protocolCommentVote.findUnique({
            where: {
              userId_commentId: { userId: voterUserId, commentId: comment.id },
            },
          });

          if (existing) {
            // Exact duplicate: ignore cleanly without resetting commitmentStatus
            if (existing.signature === vote.signature) {
              return false;
            }

            let prevCreatedAt = existing.signedCreatedAt;
            if (!prevCreatedAt && existing.signedPayloadJson) {
              try {
                const parsedPrev = JSON.parse(existing.signedPayloadJson) as {
                  created_at?: unknown;
                };
                if (typeof parsedPrev.created_at === "string") {
                  prevCreatedAt = parsedPrev.created_at;
                }
              } catch {
                /* ignore malformed legacy payload */
              }
            }
            if (prevCreatedAt) {
              const cmp = compareRfc3339Utc(vote.created_at, prevCreatedAt);
              const prevNonce = existing.nonce ?? "";
              if (cmp !== null) {
                if (cmp < 0 || (cmp === 0 && vote.nonce <= prevNonce)) {
                  return false;
                }
              } else {
                const prevTs = Date.parse(prevCreatedAt);
                if (Number.isFinite(prevTs)) {
                  if (voteTs < prevTs || (voteTs === prevTs && vote.nonce <= prevNonce)) {
                    return false;
                  }
                }
              }
            } else if (existing.nonce && existing.nonce === vote.nonce) {
              return false;
            }
          }

          // Reject signature or (voter, nonce) reuse from any other vote row
          const replayHit = await txDb.protocolCommentVote.findFirst({
            where: {
              ...(existing ? { id: { not: existing.id } } : {}),
              OR: [
                { signature: vote.signature },
                { voterWallet: vote.voter, nonce: vote.nonce },
              ],
            },
            select: { id: true },
          });
          if (replayHit) {
            return false;
          }

          const nextVal = vote.value;
          const nextVoteType =
            nextVal === 1 ? "up" : nextVal === -1 ? "down" : "retract";
          const prevVal = existing
            ? existing.voteType === "retract"
              ? 0
              : existing.value
            : 0;
          const scoreDelta = nextVal - prevVal;
          const upDelta = (nextVal === 1 ? 1 : 0) - (prevVal === 1 ? 1 : 0);
          const downDelta = (nextVal === -1 ? 1 : 0) - (prevVal === -1 ? 1 : 0);

          if (existing) {
            await txDb.protocolCommentVote.update({
              where: { id: existing.id },
              data: {
                voteType: nextVoteType,
                value: nextVal,
                voterWallet: vote.voter,
                signedPayloadJson: signedJson,
                signedCreatedAt: vote.created_at,
                signature: vote.signature,
                nonce: vote.nonce,
                commitmentStatus: "pending",
                actionBatchId: null,
                leafIndex: null,
                leafHash: null,
                source: "solana_force_include",
                forceIncludeTxSig: trimmedSig,
              },
            });
          } else if (nextVal !== 0) {
            await txDb.protocolCommentVote.create({
              data: {
                userId: voterUserId,
                commentId: comment.id,
                voteType: nextVoteType,
                value: nextVal,
                voterWallet: vote.voter,
                signedPayloadJson: signedJson,
                signedCreatedAt: vote.created_at,
                signature: vote.signature,
                nonce: vote.nonce,
                commitmentStatus: "pending",
                actionBatchId: null,
                leafIndex: null,
                leafHash: null,
                source: "solana_force_include",
                forceIncludeTxSig: trimmedSig,
              },
            });
          } else {
            return false;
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

          return true;
        });

        if (applied) {
          ingestedVotes.push(`${vote.voter}:${vote.comment_id}`);
        } else {
          skipped += 1;
        }
      }
    } catch (err) {
      skipped += 1;
      if (!isPermanentMemoValidationError(err)) {
        transientFailures += 1;
      }
    }
  }

  return {
    txSignature: trimmedSig,
    slot: tx.slot,
    ingestedComments,
    ingestedVotes,
    skipped,
    transientFailures,
  };
}

/**
 * Scans finalized Solana transactions referencing `FORCE_INCLUDE_INBOX_PUBKEY` since the
 * last stored cursor, paginating backward via `before` (100/page, up to 5 pages / 500 txs),
 * processing strictly oldest-to-newest, and advancing `lastScannedTxSig` ONLY across the
 * contiguous oldest prefix where every transaction succeeded.
 */
export async function scanRecentForceIncludeMemos(
  limit = FORCE_INCLUDE_SCAN_MAX_TXS,
): Promise<{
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

  const connection = new Connection(getSolanaRpcUrl(), "finalized");
  const maxTxs = Math.max(1, Math.min(FORCE_INCLUDE_SCAN_MAX_TXS, limit));
  const maxPages = Math.min(
    FORCE_INCLUDE_SCAN_MAX_PAGES,
    Math.ceil(maxTxs / FORCE_INCLUDE_SCAN_PAGE_LIMIT),
  );

  const collected: ConfirmedSignatureInfo[] = [];
  let before: string | undefined;

  for (let page = 0; page < maxPages && collected.length < maxTxs; page += 1) {
    const pageLimit = Math.min(FORCE_INCLUDE_SCAN_PAGE_LIMIT, maxTxs - collected.length);
    const batch = await connection.getSignaturesForAddress(
      inbox,
      {
        limit: pageLimit,
        ...(before ? { before } : {}),
        ...(cursor?.lastScannedTxSig ? { until: cursor.lastScannedTxSig } : {}),
      },
      "finalized",
    );
    if (batch.length === 0) break;
    collected.push(...batch);
    if (batch.length < pageLimit) break;
    before = batch[batch.length - 1].signature;
  }

  if (collected.length === 0) {
    return { scanned: 0, ingestedComments: 0, ingestedVotes: 0 };
  }

  let ingestedComments = 0;
  let ingestedVotes = 0;
  let scanned = 0;
  let lastContiguousSuccessSig: string | null = null;

  // Process oldest -> newest so replies after parent comments ingest in order
  const chronological = [...collected].reverse();
  for (const info of chronological) {
    scanned += 1;
    if (info.err) {
      // Permanently failed on-chain transaction — safe to advance cursor past it
      lastContiguousSuccessSig = info.signature;
      continue;
    }
    // H-12: Skip txs older than FORCE_INCLUDE_CLOCK_WINDOW_MS before RPC/DA fetch
    if (
      typeof info.blockTime === "number" &&
      Number.isFinite(info.blockTime) &&
      Date.now() - info.blockTime * 1000 > FORCE_INCLUDE_CLOCK_WINDOW_MS
    ) {
      await clearForceIncludeRetryCount(info.signature);
      lastContiguousSuccessSig = info.signature;
      continue;
    }
    try {
      const res = await ingestForceIncludeTxSignature(info.signature, {
        commitment: "finalized",
      });
      ingestedComments += res.ingestedComments.length;
      ingestedVotes += res.ingestedVotes.length;
      if ((res.transientFailures ?? 0) > 0) {
        const attempts = await incrementForceIncludeRetryCount(info.signature);
        if (attempts >= MAX_FORCE_INCLUDE_RETRIES) {
          // H-12: Dead-letter poison signature after bounded retries so one bad memo can never stall forever
          console.warn(
            `[force-include] dead-lettering poison signature ${info.signature} after ${attempts} transient DA failures`
          );
          await clearForceIncludeRetryCount(info.signature);
          lastContiguousSuccessSig = info.signature;
          continue;
        }
        break;
      }
      await clearForceIncludeRetryCount(info.signature);
      lastContiguousSuccessSig = info.signature;
    } catch {
      const attempts = await incrementForceIncludeRetryCount(info.signature);
      if (attempts >= MAX_FORCE_INCLUDE_RETRIES) {
        console.warn(
          `[force-include] dead-lettering poison signature ${info.signature} after ${attempts} scan failures`
        );
        await clearForceIncludeRetryCount(info.signature);
        lastContiguousSuccessSig = info.signature;
        continue;
      }
      break;
    }
  }

  if (lastContiguousSuccessSig) {
    await prisma.protocolForceIncludeCursor.upsert({
      where: { id: FORCE_INCLUDE_CURSOR_ID },
      create: {
        id: FORCE_INCLUDE_CURSOR_ID,
        lastScannedTxSig: lastContiguousSuccessSig,
        lastScannedAt: new Date(),
      },
      update: {
        lastScannedTxSig: lastContiguousSuccessSig,
        lastScannedAt: new Date(),
      },
    });
  }

  return {
    scanned,
    ingestedComments,
    ingestedVotes,
  };
}
