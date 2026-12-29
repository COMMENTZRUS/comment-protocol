import { Prisma } from "@prisma/client";
import {
  type ConfirmedSignatureInfo,
  type Connection,
  PublicKey,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import bs58 from "bs58";
import { prisma } from "@/lib/prisma";
import { createSolanaConnection } from "@/lib/protocol/rpc";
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
import { getAppPolicy } from "@/lib/protocol/app-policy";
import {
  categoryTagFromTargetId,
  isPrivateTopNewsBoardTarget,
  isTopNewsHeadlineTarget,
  parseTopNewsTargetUrl,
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
  canonicalJson,
  computeContentAddressedCommentId,
  isContentAddressedCommentId,
} from "@/lib/protocol/canonical-comment";
import {
  MAX_BODY_LENGTH,
  MAX_COMMENT_JSON_BYTES,
  type CanonicalCommentV1,
} from "@/lib/protocol/constants";
import * as ipfs from "@/lib/protocol/ipfs";
import {
  DuplicateCommentError,
  ingestSignedComment,
  parseCanonicalComment,
  PermanentValidationError,
  SAFE_INGEST_ERRORS,
  WalletOwnershipError,
} from "@/lib/protocol/service";
import { isValidSolanaPubkey, verifyCommentSignature } from "@/lib/protocol/signature";
import { normalizeTargetId, sha256Hex, targetHash } from "@/lib/protocol/target";

/**
 * Default permissionless Force-Include Solana inbox address.
 * Including this pubkey as a read-only non-signer key on any SPL Memo v2 Force-Include
 * transaction lets both the official committer cron AND third-party Community Indexers
 * discover all forced comments/votes in O(1) `getSignaturesForAddress` calls.
 */
export const DEFAULT_FORCE_INCLUDE_INBOX =
  "4gABtW8PD8chWvGgW32KxHMPF3L4rv2qqSRUFY96XSet";

const MAX_SOLANA_MEMO_BYTES = 566;
const MAX_MEMOS_PER_TX = 10;
const FORCE_INCLUDE_CURSOR_ID = "solana-mainnet-force-include";
const FORCE_INCLUDE_RETRY_PREFIX = "force-include-retry:";
const MAX_FORCE_INCLUDE_RETRIES = 3;
/** Minimum elapsed time before dead-lettering a tx on transient DA errors (24h, M-V4-15). */
const FORCE_INCLUDE_DEAD_LETTER_MS = 24 * 60 * 60 * 1000;
const FORCE_INCLUDE_CLOCK_WINDOW_MS = 7 * 24 * 60 * 60 * 1000; // 7 days for delayed scans
const FORCE_INCLUDE_SCAN_PAGE_LIMIT = 100;
const FORCE_INCLUDE_SCAN_MAX_PAGES = 5;
const FORCE_INCLUDE_SCAN_MAX_TXS = FORCE_INCLUDE_SCAN_PAGE_LIMIT * FORCE_INCLUDE_SCAN_MAX_PAGES;
const FORCE_INCLUDE_SIG_WALK_PAGE_LIMIT = 1_000;
const FORCE_INCLUDE_SIG_WALK_MAX_PAGES = 20;
const FORCE_INCLUDE_SIG_WALK_BUDGET_MS = 10_000;
const FORCE_INCLUDE_SCAN_TIME_BUDGET_MS = 45_000;
const FORCE_INCLUDE_CURSOR_CHECKPOINT_INTERVAL = 10;

type RetryTrackerRecord = {
  firstFailedAt: number;
  attempts: number;
};

const MAX_IN_MEMORY_RETRY_TRACKERS = 2_000;
const inMemoryRetryTrackers = new Map<string, RetryTrackerRecord>();

function setInMemoryRetryTracker(txSig: string, record: RetryTrackerRecord, nowMs: number): void {
  if (inMemoryRetryTrackers.size >= MAX_IN_MEMORY_RETRY_TRACKERS) {
    const staleCutoff = nowMs - FORCE_INCLUDE_DEAD_LETTER_MS * 2;
    for (const [k, v] of inMemoryRetryTrackers) {
      if (v.firstFailedAt <= staleCutoff) {
        inMemoryRetryTrackers.delete(k);
      }
    }
    while (inMemoryRetryTrackers.size >= MAX_IN_MEMORY_RETRY_TRACKERS) {
      const oldest = inMemoryRetryTrackers.keys().next().value;
      if (oldest === undefined) break;
      inMemoryRetryTrackers.delete(oldest);
    }
  }
  inMemoryRetryTrackers.delete(txSig);
  inMemoryRetryTrackers.set(txSig, record);
}

/** Test-only helper for bounded retry tracker verification (L-1). */
export function _recordForceIncludeRetryForTests(txSig: string, nowMs = Date.now()): number {
  setInMemoryRetryTracker(txSig, { firstFailedAt: nowMs, attempts: 1 }, nowMs);
  return inMemoryRetryTrackers.size;
}

export function _clearForceIncludeRetryTrackersForTests(): void {
  inMemoryRetryTrackers.clear();
}

/** Strictly validates a Solana transaction signature (Base58 decoding to exact 64 bytes, L-V4-04). */
export function isValidSolanaSignature(sig: string): boolean {
  if (typeof sig !== "string") return false;
  const trimmed = sig.trim();
  if (!/^[1-9A-HJ-NP-Za-km-z]{64,96}$/.test(trimmed)) return false;
  try {
    return bs58.decode(trimmed).length === 64;
  } catch {
    return false;
  }
}

function parseRetryTracker(raw: string | null | undefined, fallbackTimeMs: number): RetryTrackerRecord | null {
  if (!raw) return null;
  if (raw.startsWith("{")) {
    try {
      const parsed = JSON.parse(raw) as { firstFailedAt?: unknown; attempts?: unknown };
      if (
        typeof parsed.firstFailedAt === "number" &&
        Number.isFinite(parsed.firstFailedAt) &&
        parsed.firstFailedAt > 0 &&
        typeof parsed.attempts === "number" &&
        Number.isFinite(parsed.attempts) &&
        parsed.attempts >= 0
      ) {
        return { firstFailedAt: parsed.firstFailedAt, attempts: Math.trunc(parsed.attempts) };
      }
    } catch {
      /* fall through to legacy numeric format */
    }
  }
  const legacyAttempts = Number(raw);
  if (Number.isFinite(legacyAttempts) && legacyAttempts > 0) {
    return { firstFailedAt: fallbackTimeMs, attempts: Math.trunc(legacyAttempts) };
  }
  return null;
}

/**
 * Records a transient DA failure for `txSig` and returns whether >= 24h have elapsed
 * alongside >= MAX_FORCE_INCLUDE_RETRIES attempts (M-V4-15).
 * Never called on infrastructure RPC/DB exceptions so outages cannot drop valid txs.
 */
async function recordForceIncludeDaFailure(txSig: string): Promise<{
  attempts: number;
  elapsedMs: number;
  shouldDeadLetter: boolean;
}> {
  const retryId = `${FORCE_INCLUDE_RETRY_PREFIX}${txSig}`;
  const nowMs = Date.now();
  const memPrev = inMemoryRetryTrackers.get(txSig);
  let firstFailedAt = memPrev?.firstFailedAt ?? nowMs;
  let attempts = (memPrev?.attempts ?? 0) + 1;

  try {
    const existing = await prisma.protocolForceIncludeCursor.findUnique({
      where: { id: retryId },
    });
    const parsed = parseRetryTracker(
      existing?.lastScannedTxSig,
      existing?.lastScannedAt?.getTime() ?? nowMs,
    );
    if (parsed) {
      firstFailedAt = Math.min(firstFailedAt, parsed.firstFailedAt);
      attempts = Math.max(attempts, parsed.attempts + 1);
    }
    const payload = JSON.stringify({ firstFailedAt, attempts });
    await prisma.protocolForceIncludeCursor.upsert({
      where: { id: retryId },
      create: {
        id: retryId,
        lastScannedTxSig: payload,
        lastScannedAt: new Date(nowMs),
      },
      update: {
        lastScannedTxSig: payload,
        lastScannedAt: new Date(nowMs),
      },
    });
  } catch {
    /* keep in-memory fallback */
  }

  setInMemoryRetryTracker(txSig, { firstFailedAt, attempts }, nowMs);
  const elapsedMs = Math.max(0, nowMs - firstFailedAt);
  return {
    attempts,
    elapsedMs,
    shouldDeadLetter:
      attempts >= MAX_FORCE_INCLUDE_RETRIES && elapsedMs >= FORCE_INCLUDE_DEAD_LETTER_MS,
  };
}

async function clearForceIncludeRetryCount(txSig: string): Promise<void> {
  inMemoryRetryTrackers.delete(txSig);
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
    const normalizedTarget = normalizeTargetId(comment.target.type, comment.target.id);
    if (comment.target.id !== normalizedTarget) {
      throw new Error("Target ID must be normalized");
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

    // H-13 / H-V4-10: Reject private TopNews boards (`a-rich-mans-news`) unconditionally for ALL url
    // targets regardless of `appId`, and reject TopNews headline roots BEFORE pinning to IPFS/Arweave.
    if (comment.target.type === "url") {
      if (isPrivateTopNewsBoardTarget(comment.target.id)) {
        throw new Error("Private board comments are not permitted on public protocol");
      }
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

    const isHeadlineMirror = isTopNewsHeadlineTarget(comment.target.id, comment.client);
    if (isHeadlineMirror) {
      throw new Error("Headline root comments are not permitted via force-include");
    }
    if (appId === "topnews") {
      if (comment.target.type !== "url") {
        throw new Error("Invalid TopNews target URL");
      }
      const parsedTopNews = parseTopNewsTargetUrl(comment.target.id);
      if (!parsedTopNews) {
        throw new Error("Invalid TopNews target URL");
      }
      if (PRIVATE_TOPNEWS_BOARDS.has(parsedTopNews.boardSlug)) {
        throw new Error("Private board comments are not permitted on public protocol");
      }
    }

    const app = await prisma.protocolApp.findUnique({
      where: { id: appId },
      select: { id: true },
    });
    if (!app) {
      throw new Error("Unknown appId");
    }

    const commentKind = comment.comment_kind ?? "human";
    if (commentKind === "agent") {
      if (!comment.agent_did?.trim()) {
        throw new Error("agent_did required for agent comments");
      }
      const policy = await getAppPolicy(appId);
      if (!policy?.allowAgents) {
        throw new Error("Agent comments not allowed for this app");
      }
    } else if (commentKind !== "human") {
      throw new Error("Invalid comment_kind");
    }

    commentId = computeContentAddressedCommentId(comment);

    // H-V4-10: Check duplicates BEFORE spending Pinata/Arweave upload quota.
    const existingDuplicate = await prisma.protocolComment.findFirst({
      where: {
        OR: [
          { id: commentId },
          { signature: comment.signature },
          { authorWallet: comment.author, nonce: comment.nonce },
        ],
      },
      select: { id: true },
    });
    if (existingDuplicate) {
      throw new DuplicateCommentError("Duplicate comment signature or nonce");
    }

    // Dry-run 566-byte Solana Memo limit BEFORE uploading to Arweave/IPFS
    buildForceCommentMemo({
      appId,
      commentId,
      arweaveTxId: "A".repeat(43),
    });

    const arUploaded = await uploadJsonToArweave(
      "comment-protocol-force-comment.v1",
      comment as unknown as Record<string, unknown>,
      [
        { name: "Protocol-App", value: appId },
        { name: "Comment-Id", value: commentId },
        { name: "Target-Hash", value: comment.target_hash },
      ],
    );
    arweaveTxId = arUploaded?.arweaveTxId ?? null;

    if (arweaveTxId) {
      // C-2: Arweave DA is present — omit local `cpv1_` CID from Solana memo so
      // third-party indexers never encounter non-public local CIDs.
      cid = null;
    } else {
      // C-2: Arweave unavailable — fall back to external public IPFS pinning (never `localOnly: true`).
      // Refuse to emit a zero-DA Solana memo that would burn user SOL and permanently drop the comment.
      let pinnedCid: string | null = null;
      try {
        const pinned = await ipfs.pinCommentObject(comment);
        const isPublicGatewayCid =
          typeof ipfs.isValidGatewayCid === "function"
            ? ipfs.isValidGatewayCid(pinned.cid)
            : /^(Qm[1-9A-HJ-NP-Za-km-z]{44}|b[a-z2-7]{58,})$/.test(pinned.cid) &&
              !ipfs.isSyntheticCid(pinned.cid);
        if (isPublicGatewayCid) {
          pinnedCid = pinned.cid;
        }
      } catch {
        pinnedCid = null;
      }
      if (!pinnedCid) {
        throw new Error(
          "Force-include requires public Arweave or IPFS data availability; both Arweave upload and external IPFS pinning are unavailable",
        );
      }
      cid = pinnedCid;
    }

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
      const connection = createSolanaConnection("confirmed", 15_000);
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
      const tx = new Transaction({ feePayer: payerKey }).add(ix);
      // L-V4-02: Fetch priority fees BEFORE fetching recent blockhash so blockhash freshness is preserved.
      await prependPriorityFeeInstructions(tx, {
        rpcUrl: connection.rpcEndpoint,
        feePayer: payerKey,
        computeUnitLimit: 100_000,
        maxMicroLamports: MAX_PRIORITY_FEE_MICRO_LAMPORTS,
      });
      const { blockhash } = await connection.getLatestBlockhash("confirmed");
      tx.recentBlockhash = blockhash;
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

function txContainsAccountKey(
  tx: Awaited<ReturnType<Connection["getTransaction"]>>,
  targetAddress: string,
): boolean {
  if (!tx || !tx.transaction?.message) return false;
  try {
    const accountKeys = tx.transaction.message.getAccountKeys({
      accountKeysFromLookups: tx.meta?.loadedAddresses,
    });
    for (let i = 0; i < accountKeys.length; i += 1) {
      const key = accountKeys.get(i);
      if (key && key.toBase58() === targetAddress) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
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

  const pushIfMemo = (programIdIndex: number, data: unknown): boolean => {
    if (out.length >= MAX_MEMOS_PER_TX) return false;
    const progKey = accountKeys.get(programIdIndex);
    if (!progKey || progKey.toBase58() !== SOLANA_MEMO_PROGRAM_ID) return true;
    const text = decodeMemoInstructionData(data);
    if (text) out.push(text);
    return out.length < MAX_MEMOS_PER_TX;
  };

  const compiledIxs = msg.compiledInstructions;
  const visitedInner = new Set<number>();
  for (let i = 0; i < compiledIxs.length && out.length < MAX_MEMOS_PER_TX; i += 1) {
    const ix = compiledIxs[i];
    if (!pushIfMemo(ix.programIdIndex, ix.data)) break;
    const inners = innerByIndex.get(i);
    if (inners) {
      visitedInner.add(i);
      for (const innerIx of inners) {
        if (!pushIfMemo(innerIx.programIdIndex, innerIx.data)) break;
      }
    }
  }

  // Defensively capture any inner instruction groups whose index did not match
  for (const [idx, inners] of innerByIndex.entries()) {
    if (out.length >= MAX_MEMOS_PER_TX) break;
    if (visitedInner.has(idx)) continue;
    for (const innerIx of inners) {
      if (!pushIfMemo(innerIx.programIdIndex, innerIx.data)) break;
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
  if (!isValidSolanaSignature(trimmedSig)) {
    throw new Error("Invalid Solana transaction signature");
  }

  const commitment = opts?.commitment ?? "confirmed";
  const connection = createSolanaConnection(commitment, 15_000);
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

  // H-V4-10: Require the configured force-include inbox pubkey in the tx account keys.
  const inboxAddress = getForceIncludeInboxAddress();
  if (!txContainsAccountKey(tx, inboxAddress)) {
    throw new Error("Transaction does not reference the force-include inbox address");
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
        let verifiedPublicCid: string | null = null;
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
          const ipfsRes = await ipfs.fetchCommentObjectByCidDetailed(parsed.cid);
          if (ipfsRes.status === "ok") {
            rawObj = ipfsRes.data;
            const isPublicCid =
              typeof ipfs.isValidGatewayCid === "function"
                ? ipfs.isValidGatewayCid(parsed.cid)
                : /^(Qm[1-9A-HJ-NP-Za-km-z]{44}|b[a-z2-7]{58,})$/.test(parsed.cid) &&
                  !ipfs.isSyntheticCid(parsed.cid);
            if (isPublicCid) {
              verifiedPublicCid = parsed.cid;
            }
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
          ...(verifiedPublicCid ? { overrideCid: verifiedPublicCid } : {}),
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

          // M-V4-15: Skip same-value force-include vote replays on already-signed/committed votes
          // so committed Merkle vote proofs (actionBatchId, leafIndex, leafHash) are never erased.
          if (existing && prevVal === nextVal && existing.commitmentStatus !== "legacy") {
            return false;
          }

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
                committingAt: null,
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
                committingAt: null,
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
 * last stored cursor. Walks lightweight signatures backward to `until` (or the 7-day
 * ingestible window cutoff), processes the oldest contiguous slice first under a 45s
 * soft time budget, checkpoints `lastScannedTxSig` every 10 txs + `finally`, and NEVER
 * advances `lastScannedTxSig` past an unscanned gap (C-V4-11, M-V4-15).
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

  const startedAt = Date.now();
  const inbox = new PublicKey(getForceIncludeInboxAddress());
  const cursor = await prisma.protocolForceIncludeCursor.findUnique({
    where: { id: FORCE_INCLUDE_CURSOR_ID },
  });

  const connection = createSolanaConnection("finalized", 15_000);
  const maxTxsToProcess = Math.max(1, Math.min(FORCE_INCLUDE_SCAN_MAX_TXS, limit));

  // Lightweight signature-only walk backward to `until` (or 7-day ingestible edge)
  // so >500-tx bursts never create a skipped gap and permanently censor older txs (C-V4-11).
  const collected: ConfirmedSignatureInfo[] = [];
  let before: string | undefined;
  let reachedUntil = false;
  const minIngestibleBlockTimeSec = Math.floor(
    (startedAt - FORCE_INCLUDE_CLOCK_WINDOW_MS) / 1000,
  );

  for (let page = 0; page < FORCE_INCLUDE_SIG_WALK_MAX_PAGES; page += 1) {
    if (page > 0 && Date.now() - startedAt >= FORCE_INCLUDE_SIG_WALK_BUDGET_MS) {
      break;
    }
    const pageLimit = FORCE_INCLUDE_SIG_WALK_PAGE_LIMIT;
    const batch = await connection.getSignaturesForAddress(
      inbox,
      {
        limit: pageLimit,
        ...(before ? { before } : {}),
        ...(cursor?.lastScannedTxSig ? { until: cursor.lastScannedTxSig } : {}),
      },
      "finalized",
    );
    if (batch.length === 0) {
      reachedUntil = true;
      break;
    }
    collected.push(...batch);
    if (batch.length < pageLimit) {
      reachedUntil = true;
      break;
    }
    const oldestInBatch = batch[batch.length - 1];
    if (
      typeof oldestInBatch.blockTime === "number" &&
      Number.isFinite(oldestInBatch.blockTime) &&
      oldestInBatch.blockTime > 0 &&
      oldestInBatch.blockTime < minIngestibleBlockTimeSec
    ) {
      // Everything strictly older than this tx is outside FORCE_INCLUDE_CLOCK_WINDOW_MS anyway.
      reachedUntil = true;
      break;
    }
    before = oldestInBatch.signature;
  }

  if (collected.length === 0) {
    return { scanned: 0, ingestedComments: 0, ingestedVotes: 0 };
  }

  let ingestedComments = 0;
  let ingestedVotes = 0;
  let scanned = 0;
  let lastContiguousSuccessSig: string | null = null;
  let lastPersistedCursorSig: string | null = cursor?.lastScannedTxSig ?? null;

  // NEVER advance `lastScannedTxSig` past an unscanned gap when `!reachedUntil` (C-V4-11).
  const canAdvanceCursor = reachedUntil;

  const persistCursor = async (sig: string) => {
    if (!canAdvanceCursor || !sig || sig === lastPersistedCursorSig) return;
    await prisma.protocolForceIncludeCursor.upsert({
      where: { id: FORCE_INCLUDE_CURSOR_ID },
      create: {
        id: FORCE_INCLUDE_CURSOR_ID,
        lastScannedTxSig: sig,
        lastScannedAt: new Date(),
      },
      update: {
        lastScannedTxSig: sig,
        lastScannedAt: new Date(),
      },
    });
    lastPersistedCursorSig = sig;
  };

  // Process oldest contiguous slice first (oldest -> newest) so replies follow parents
  // and advancing the cursor leaves newer slices intact for the next cron tick.
  const chronological = [...collected].reverse().slice(0, maxTxsToProcess);
  let sinceCheckpoint = 0;

  try {
    for (const info of chronological) {
      if (Date.now() - startedAt >= FORCE_INCLUDE_SCAN_TIME_BUDGET_MS) {
        break;
      }
      scanned += 1;
      if (info.err) {
        // Permanently failed on-chain transaction — safe to advance cursor past it
        lastContiguousSuccessSig = info.signature;
        sinceCheckpoint += 1;
        if (sinceCheckpoint >= FORCE_INCLUDE_CURSOR_CHECKPOINT_INTERVAL && lastContiguousSuccessSig) {
          await persistCursor(lastContiguousSuccessSig);
          sinceCheckpoint = 0;
        }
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
        sinceCheckpoint += 1;
        if (sinceCheckpoint >= FORCE_INCLUDE_CURSOR_CHECKPOINT_INTERVAL && lastContiguousSuccessSig) {
          await persistCursor(lastContiguousSuccessSig);
          sinceCheckpoint = 0;
        }
        continue;
      }
      try {
        const res = await ingestForceIncludeTxSignature(info.signature, {
          commitment: "finalized",
        });
        ingestedComments += res.ingestedComments.length;
        ingestedVotes += res.ingestedVotes.length;
        if ((res.transientFailures ?? 0) > 0) {
          const tracker = await recordForceIncludeDaFailure(info.signature);
          if (tracker.shouldDeadLetter) {
            // M-V4-15: Dead-letter only after >=24h elapsed AND >=3 transient DA failures.
            console.warn(
              `[force-include] dead-lettering poison signature ${info.signature} after ${tracker.attempts} DA failures over ${Math.round(tracker.elapsedMs / 3_600_000)}h`,
            );
            await clearForceIncludeRetryCount(info.signature);
            lastContiguousSuccessSig = info.signature;
            sinceCheckpoint += 1;
            continue;
          }
          break;
        }
        await clearForceIncludeRetryCount(info.signature);
        lastContiguousSuccessSig = info.signature;
        sinceCheckpoint += 1;
        if (sinceCheckpoint >= FORCE_INCLUDE_CURSOR_CHECKPOINT_INTERVAL && lastContiguousSuccessSig) {
          await persistCursor(lastContiguousSuccessSig);
          sinceCheckpoint = 0;
        }
      } catch (err) {
        // M-V4-15: Never increment poison retry count on infrastructure RPC/DB exceptions!
        // Stop cleanly and let the next cron tick retry from the last checkpointed cursor.
        if (isPermanentMemoValidationError(err)) {
          await clearForceIncludeRetryCount(info.signature);
          lastContiguousSuccessSig = info.signature;
          sinceCheckpoint += 1;
          continue;
        }
        break;
      }
    }
  } finally {
    if (canAdvanceCursor && lastContiguousSuccessSig && lastContiguousSuccessSig !== lastPersistedCursorSig) {
      await persistCursor(lastContiguousSuccessSig).catch(() => {});
    }
  }

  return {
    scanned,
    ingestedComments,
    ingestedVotes,
  };
}
