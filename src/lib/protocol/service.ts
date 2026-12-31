import crypto from "node:crypto";
import { after } from "next/server";
import { stableStringifyAppContext } from "@commentzrus/protocol-sdk";
import { extractApexHostFromTarget } from "@/lib/hostname";
import { prisma } from "@/lib/prisma";
import {
  fetchPrivyUserAccountsStrict,
  verifyPrivyUserOwnsSolanaWallet,
} from "@/lib/privy";
import {
  computeAuthorBadgeSummariesBatch,
  type CommenterBadgeSummary,
  type EarnedEmojiBadge,
} from "@/lib/badges";
import { HUMANITY_TIER_VERIFIED_HUMAN } from "./humanity";

import type { CanonicalCommentV1, CommentTargetType } from "./constants";

import { MAX_BODY_LENGTH, MAX_COMMENT_JSON_BYTES } from "./constants";

import {
  attachSignature,
  canonicalJson,
  cidHashFromCid,
  computeContentAddressedCommentId,
  isContentAddressedCommentId,
  UNSAFE_SINGLE_LINE_RE,
} from "./canonical-comment";
import {
  canonicalActionJson,
  compareRfc3339Utc,
  isTimestampWithinWindow,
  parseStrictRfc3339Utc,
  verifySignedDelete,
  verifySignedVote,
  type CanonicalDeleteV1,
  type CanonicalVoteV1,
} from "./canonical-action";

import {
  canonicalizeCategoryTag,
  categoryTagFromTargetId,
  EXCLUDE_HEADLINE_MIRROR_WHERE,
  isPrivateTopNewsBoardTarget,
  isTopNewsHeadlineTarget,
  parseTopNewsTargetUrl,
  PRIVATE_TOPNEWS_BOARDS,
  resolveTopNewsBoardInfo,
} from "./category";

import { bumpReputationOnComment } from "./reputation";
import { maybeBumpWalletAgedTier } from "./wallet-aged-tier";

import type { TrustEnrichedNode } from "./thread-sort";
import { filterCommentTree, sortCommentTree, type ThreadFilter, type ThreadSort } from "./thread-sort";

import { checkThreadGate } from "./thread-gate";
import {
  commentIdsWithOpenReports,
  getLensRules,
} from "./moderation-latent";
import { getAppPolicy } from "./app-policy";
import {
  authorDisplayKey,
  linkWalletToUser,
  resolveAuthorDisplaysBatch,
} from "./identity";

import * as ipfs from "./ipfs";

import {
  isCanonicalBase58Ed25519Signature,
  isValidSolanaPubkey,
  verifyCommentSignature,
} from "./signature";

import { normalizeTargetId, sha256Hex, targetHash } from "./target";



export type ProtocolCommentTreeNode = {

  id: string;

  appId: string;

  targetHash: string;

  targetType: string;

  targetId: string;

  authorWallet: string;

  authorOwnerWallet?: string | null;

  authorUsername: string | null;

  parentId: string | null;

  body: string;

  bodyFormat: string;

  cid: string;

  cidHash: string;

  signature: string;

  nonce: string;

  client: string;

  signedCreatedAt: string;

  contentAddressed: boolean;

  score: number;

  upvotes: number;

  downvotes: number;

  commitmentStatus: string;

  categoryTag: string | null;

  authorHumanityTier: number;

  authorReputation: number;

  authorBadges?: EarnedEmojiBadge[];

  authorStreakDays?: number;

  authorHumanityVerified?: boolean;

  authorGitcoinVerified?: boolean;

  authorOg69Verified?: boolean;

  authorReputationUsdc?: number;

  verifiedOnChain: boolean;

  onChainBatchId: string | null;

  commitTxSignature: string | null;

  leafIndex: number | null;

  leafHash: string | null;

  merkleRoot: string | null;

  merkleProof: string[] | null;

  treeSize: number | null;

  arweaveTxId: string | null;

  source: string;

  forceIncludeTxSig: string | null;

  commentKind: string;

  agentDid: string | null;

  hasActiveStake: boolean;

  createdAt: string;

  replies: ProtocolCommentTreeNode[];

};



type CommentRow = {

  id: string;

  appId: string;

  targetHash: string;

  targetType: string;

  targetId: string;

  authorWallet: string;

  userId: string | null;

  parentId: string | null;

  body: string;

  bodyFormat: string;

  cid: string;

  cidHash: string;

  signature: string;

  nonce: string;

  client: string;

  score: number;

  upvotes: number;

  downvotes: number;

  commitmentStatus: string;

  categoryTag: string | null;

  createdAt: Date;

  hidden: boolean;

  onChainBatchId: bigint | null;

  commitTxSignature: string | null;

  leafIndex: number | null;

  leafHash: string | null;

  merkleRoot: string | null;

  merkleProof: unknown;

  arweaveTxId: string | null;

  source: string;

  forceIncludeTxSig: string | null;

  signedCreatedAt?: string | null;

  commentKind: string;

  agentDid: string | null;

  protocolBatch?: { arweaveTxId: string | null; leafCount?: number | null } | null;

  user: {
    privyDid?: string | null;
    humanityTier: number;
    protocolReputationScore: number;
    walletAddress?: string | null;
    ethWalletAddress?: string | null;
  } | null;

};

const FORCE_INCLUDE_DID_PREFIX = "did:solana:force:";

/**
 * Ensures a Privy-authenticated user posting via an ephemeral delegated web/extension session key
 * still has their canonical Solana / EVM owner wallet linked on `User` so `authorOwnerWallet` is
 * never `null` on public feeds and L2 prize pools never drop delegated-session commenters.
 */
export async function syncMissingUserWalletsFromPrivy(
  userId: string,
  privyDid: string | null | undefined,
  existingSol?: string | null,
  existingEth?: string | null,
): Promise<{ walletAddress: string | null; ethWalletAddress: string | null }> {
  let walletAddress = existingSol?.trim() || null;
  let ethWalletAddress = existingEth?.trim() || null;
  const cleanDid = (privyDid || "").trim();
  if (
    (walletAddress && ethWalletAddress) ||
    !cleanDid ||
    cleanDid.startsWith(FORCE_INCLUDE_DID_PREFIX)
  ) {
    return { walletAddress, ethWalletAddress };
  }

  try {
    const res = await fetchPrivyUserAccountsStrict(cleanDid, false);
    if (!res.ok) return { walletAddress, ethWalletAddress };
    const sol = res.summary.solanaWallets[0]?.trim() || null;
    const evm = res.summary.evmWallets[0]?.trim() || null;

    // H-11: Only emit/return sol/evm when the DB write actually succeeds (`linked === true` / `count > 0`)
    // and normalize `ethWalletAddress` to lowercase so tips and unique indexes stay canonical.
    if (!walletAddress && sol) {
      const linked = await linkWalletToUser(userId, sol).catch(() => false);
      if (linked) {
        walletAddress = sol;
      }
    }
    if (!ethWalletAddress && evm) {
      const evmLower = evm.toLowerCase();
      const updated = await prisma.user
        .updateMany({
          where: { id: userId, ethWalletAddress: null },
          data: { ethWalletAddress: evmLower },
        })
        .catch(() => ({ count: 0 }));
      if (updated.count > 0) {
        ethWalletAddress = evmLower;
      }
    }
  } catch {
    /* non-blocking fallback */
  }
  return { walletAddress, ethWalletAddress };
}

function resolveBadgeSummary(
  badgeMap: Map<string, CommenterBadgeSummary> | undefined,
  userId: string | null | undefined,
  authorWallet: string,
  authorUsername: string | null,
  authorOwnerWallet?: string | null,
): CommenterBadgeSummary | undefined {
  if (!badgeMap || badgeMap.size === 0) return undefined;
  return (
    (userId ? badgeMap.get(userId) : undefined) ??
    (authorOwnerWallet ? badgeMap.get(authorOwnerWallet) ?? badgeMap.get(authorOwnerWallet.toLowerCase()) : undefined) ??
    badgeMap.get(authorWallet) ??
    badgeMap.get(authorWallet.toLowerCase()) ??
    (authorUsername ? badgeMap.get(authorUsername.toLowerCase()) : undefined)
  );
}

function rowToNodeSync(
  row: CommentRow,
  authorMap: Map<string, string>,
  stakedIds?: Set<string>,
  signedCreatedAtByCid?: Map<string, string>,
  badgeMap?: Map<string, CommenterBadgeSummary>,
): ProtocolCommentTreeNode {
  const authorOwnerWallet =
    row.user?.walletAddress ??
    row.user?.ethWalletAddress ??
    null;
  // H-11: Return `null` for canonical `authorUsername` when no username is set (never fabricate
  // an ephemeral 8-char wallet prefix as a canonical username).
  const authorUsername =
    authorMap.get(authorDisplayKey(row.authorWallet, row.userId)) ?? null;
  const badgeSummary = resolveBadgeSummary(
    badgeMap,
    row.userId,
    row.authorWallet,
    authorUsername,
    authorOwnerWallet,
  );
  const baseTier = row.user?.humanityTier ?? 0;
  const authorHumanityTier =
    badgeSummary?.humanityVerified || badgeSummary?.gitcoinVerified
      ? Math.max(baseTier, HUMANITY_TIER_VERIFIED_HUMAN)
      : baseTier;
  const merkleProof = Array.isArray(row.merkleProof)
    ? (row.merkleProof.filter((x): x is string => typeof x === "string"))
    : null;
  return {
    id: row.id,
    appId: row.appId,
    targetHash: row.targetHash,
    targetType: row.targetType,
    targetId: row.targetId,
    authorWallet: row.authorWallet,
    authorOwnerWallet,
    authorUsername,
    parentId: row.parentId,
    body: row.body,
    bodyFormat: row.bodyFormat,
    cid: row.cid,
    cidHash: row.cidHash,
    signature: row.signature,
    nonce: row.nonce,
    client: row.client,
    signedCreatedAt:
      row.signedCreatedAt ?? signedCreatedAtByCid?.get(row.cid) ?? row.createdAt.toISOString(),
    contentAddressed: isContentAddressedCommentId(row.id),
    score: row.score,
    upvotes: row.upvotes,
    downvotes: row.downvotes,
    commitmentStatus: row.commitmentStatus,
    categoryTag: row.categoryTag,
    authorHumanityTier,
    authorReputation: row.user?.protocolReputationScore ?? 0,
    authorBadges: badgeSummary?.badges ?? [],
    authorStreakDays: badgeSummary?.streakDays ?? 0,
    authorHumanityVerified: badgeSummary?.humanityVerified ?? false,
    authorGitcoinVerified: badgeSummary?.gitcoinVerified ?? false,
    authorOg69Verified: badgeSummary?.og69Verified ?? false,
    authorReputationUsdc: badgeSummary?.reputationUsdc ?? 0,
    verifiedOnChain: row.commitmentStatus === "committed",
    onChainBatchId: row.onChainBatchId?.toString() ?? null,
    commitTxSignature: row.commitTxSignature ?? null,
    leafIndex: row.leafIndex ?? null,
    leafHash: row.leafHash ?? null,
    merkleRoot: row.merkleRoot ?? null,
    merkleProof,
    treeSize: row.protocolBatch?.leafCount ?? null,
    arweaveTxId: row.arweaveTxId ?? row.protocolBatch?.arweaveTxId ?? null,
    source: row.source ?? "api",
    forceIncludeTxSig: row.forceIncludeTxSig ?? null,
    commentKind: row.commentKind ?? "human",
    agentDid: row.agentDid ?? null,
    hasActiveStake: stakedIds?.has(row.id) ?? false,
    createdAt: row.createdAt.toISOString(),
    replies: [],
  };
}

function isLocalCidSafe(cid: string): boolean {
  try {
    if (typeof ipfs.isLocalCommentCid === "function") {
      return ipfs.isLocalCommentCid(cid);
    }
  } catch {
    /* partial test mock of ./ipfs */
  }
  return /^cpv1_[a-f0-9]{64}$/.test(cid);
}

function computeLocalCidSafe(signed: CanonicalCommentV1): { cid: string; cidHash: string } {
  try {
    if (typeof ipfs.computeLocalCommentCid === "function") {
      return ipfs.computeLocalCommentCid(signed);
    }
  } catch {
    /* partial test mock of ./ipfs */
  }
  const cid = `cpv1_${sha256Hex(canonicalJson(signed))}`;
  return { cid, cidHash: sha256Hex(cid) };
}

function serializeCanonicalExtrasSafe(signed: CanonicalCommentV1): string | null {
  try {
    if (typeof ipfs.serializeCanonicalExtras === "function") {
      return ipfs.serializeCanonicalExtras(signed);
    }
  } catch {
    /* partial test mock of ./ipfs */
  }
  return null;
}

const PUBLIC_IPFS_GATEWAY_CID_RE = /^(Qm[1-9A-HJ-NP-Za-km-z]{44}|b[a-z2-7]{58,})$/;

function isVerifiedPublicCidSafe(cid: string): boolean {
  try {
    if (typeof ipfs.isValidGatewayCid === "function") {
      return ipfs.isValidGatewayCid(cid);
    }
  } catch {
    /* partial test mock of ./ipfs */
  }
  if (!PUBLIC_IPFS_GATEWAY_CID_RE.test(cid)) return false;
  if (cid.startsWith("bafy") && cid.length >= 60 && /^bafy[a-f0-9]+$/.test(cid)) {
    return false;
  }
  return true;
}

async function resolveSignedCreatedAtByCid(
  rows: Array<{ cid: string; signedCreatedAt?: string | null }>,
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const cids = Array.from(
    new Set(
      rows
        .filter((r) => !r.signedCreatedAt && r.cid && !isLocalCidSafe(r.cid))
        .map((r) => r.cid),
    ),
  );
  if (cids.length === 0) return out;
  const blobs = await prisma.protocolIpfsBlob.findMany({
    where: { cid: { in: cids } },
    select: { cid: true, json: true },
  });
  for (const b of blobs) {
    try {
      const parsed = JSON.parse(b.json) as { created_at?: unknown };
      if (typeof parsed.created_at === "string" && parsed.created_at.length > 0) {
        out.set(b.cid, parsed.created_at);
      }
    } catch {
      /* ignore malformed blob */
    }
  }
  return out;
}

async function buildTree(rows: CommentRow[], stakedIds?: Set<string>): Promise<ProtocolCommentTreeNode[]> {
  // H-11 / C-V4-13: Public GET reads must never trigger write-on-read or live Privy lookups.
  const [authorMap, signedCreatedAtByCid, badgeMap] = await Promise.all([
    resolveAuthorDisplaysBatch(rows),
    resolveSignedCreatedAtByCid(rows),
    computeAuthorBadgeSummariesBatch(
      rows.map((r) => ({ userId: r.userId, walletAddress: r.authorWallet })),
      { includePrivy: false },
    ),
  ]);
  const map = new Map<string, ProtocolCommentTreeNode>();

  for (const row of rows) {
    map.set(
      row.id,
      rowToNodeSync(row, authorMap, stakedIds, signedCreatedAtByCid, badgeMap),
    );
  }

  const roots: ProtocolCommentTreeNode[] = [];

  for (const node of map.values()) {
    if (node.parentId && map.has(node.parentId)) {
      map.get(node.parentId)!.replies.push(node);
    } else {
      roots.push(node);
    }
  }

  return roots;
}

const COMMENT_NODE_SELECT = {
  id: true,
  appId: true,
  targetHash: true,
  targetType: true,
  targetId: true,
  authorWallet: true,
  userId: true,
  parentId: true,
  body: true,
  bodyFormat: true,
  cid: true,
  cidHash: true,
  signature: true,
  nonce: true,
  client: true,
  score: true,
  upvotes: true,
  downvotes: true,
  commitmentStatus: true,
  categoryTag: true,
  createdAt: true,
  hidden: true,
  onChainBatchId: true,
  commitTxSignature: true,
  leafIndex: true,
  leafHash: true,
  merkleRoot: true,
  merkleProof: true,
  arweaveTxId: true,
  source: true,
  forceIncludeTxSig: true,
  signedCreatedAt: true,
  commentKind: true,
  agentDid: true,
  user: {
    select: {
      humanityTier: true,
      protocolReputationScore: true,
      walletAddress: true,
      ethWalletAddress: true,
    },
  },
  protocolBatch: { select: { arweaveTxId: true, leafCount: true } },
} as const;

function schedulePostIngestWork(fn: () => Promise<unknown>, label: string): void {
  const run = () =>
    fn().catch((err) => {
      console.warn(`[protocol/service] post-ingest ${label} failed:`, err);
    });
  try {
    after(run);
  } catch {
    // Fallback when invoked outside Next.js request scope (e.g., cron or unit tests).
    void run();
  }
}



export class DuplicateCommentError extends Error {
  readonly status = 409;
  constructor(message = "Duplicate comment") {
    super(message);
    this.name = "DuplicateCommentError";
  }
}

export class WalletOwnershipError extends Error {
  readonly status = 403;
  constructor(message = "Authenticated user does not own author wallet") {
    super(message);
    this.name = "WalletOwnershipError";
  }
}

export class PermanentValidationError extends Error {
  readonly status = 400;
  readonly permanent = true;
  constructor(message: string) {
    super(message);
    this.name = "PermanentValidationError";
  }
}

export const SAFE_INGEST_ERRORS = new Set([
  "Unsupported comment schema",
  "Invalid author wallet",
  "Invalid URL target",
  "Target ID must be normalized",
  "Invalid TopNews target URL",
  "Private board comments are not permitted on public protocol",
  "Authentication required for TopNews headline root",
  "Headline root comments are not permitted via force-include",
  "Headline root cannot be a reply",
  "Invalid headline attestation",
  "Headline root comment already exists",
  "Comment timestamp outside allowed window",
  "parentId mismatch with signed comment",
  "target_hash mismatch",
  "Invalid signature",
  "Unknown appId",
  "Thread gate denied",
  "agent_did required for agent comments",
  "Agent comments not allowed for this app",
  "Invalid comment_kind",
  "Parent comment not found",
  "CID hash mismatch",
]);

const DEFAULT_CLOCK_SKEW_MS = 10 * 60 * 1000;

function verifyOptionalHeadlineAttestation(
  attestation: string | null | undefined,
  input: {
    targetId: string;
    authorWallet: string;
    body: string;
    createdAt: string;
    nonce: string;
  },
): boolean {
  const secret = process.env.TOPNEWS_HEADLINE_ATTESTATION_SECRET?.trim();
  const isProd = process.env.NODE_ENV === "production";
  if (!secret) {
    // Fail closed whenever strict attestation enforcement is enabled (H-V4-13).
    if (process.env.TOPNEWS_HEADLINE_ATTESTATION_REQUIRED === "true") {
      return false;
    }
    return true;
  }

  const raw = attestation?.trim() ?? "";
  if (!raw) return false;

  // H-V4-13: Verify `topnews-headline-v2` binding targetId, authorWallet, sha256(body), createdAt, and nonce.
  const bodyHash = sha256Hex(input.body);
  const expectedV2 = crypto
    .createHmac("sha256", secret)
    .update(
      `topnews-headline-v2:${input.targetId}:${input.authorWallet}:${bodyHash}:${input.createdAt}:${input.nonce}`,
      "utf8",
    )
    .digest();

  const v2Candidate = raw.startsWith("v2:") ? raw.slice(3) : raw;
  if (/^[a-f0-9]{64}$/i.test(v2Candidate)) {
    const actualV2 = Buffer.from(v2Candidate, "hex");
    if (actualV2.length === expectedV2.length && crypto.timingSafeEqual(actualV2, expectedV2)) {
      return true;
    }
  }

  // Optional legacy v1 transition support when explicitly configured (or non-prod default).
  const allowV1 =
    !raw.startsWith("v2:") &&
    (process.env.TOPNEWS_HEADLINE_ATTESTATION_ALLOW_V1 === "true" ||
      (!isProd && process.env.TOPNEWS_HEADLINE_ATTESTATION_ALLOW_V1 !== "false"));
  if (allowV1 && /^[a-f0-9]{64}$/i.test(raw)) {
    const expectedV1 = crypto
      .createHmac("sha256", secret)
      .update(`topnews-headline-v1:${input.targetId}:${input.authorWallet}`, "utf8")
      .digest();
    const actualV1 = Buffer.from(raw, "hex");
    if (actualV1.length === expectedV1.length && crypto.timingSafeEqual(actualV1, expectedV1)) {
      return true;
    }
  }

  return false;
}

export async function ingestSignedComment(

  signed: CanonicalCommentV1,

  opts: {
    appId: string;
    userId?: string | null;
    verifiedExtPubkey?: string | null;
    parentProtocolId?: string | null;
    headlineAttestation?: string | null;
    maxClockSkewMs?: number;
    source?: "api" | "solana_force_include";
    forceIncludeTxSig?: string | null;
    arweaveTxId?: string | null;
    /** Verified public IPFS CID preserved from a `solana_force_include` memo for Community Indexer `cidHash` parity. */
    overrideCid?: string | null;
  },

): Promise<{ id: string; cid: string; targetHash: string }> {

  if (signed.schema !== "comment.v1" || signed.protocol !== "comment-protocol") {

    throw new PermanentValidationError("Unsupported comment schema");

  }

  if (!isValidSolanaPubkey(signed.author)) {

    throw new PermanentValidationError("Invalid author wallet");

  }

  if (signed.target.type === "url" && !isValidHttpUrlTarget(signed.target.id)) {
    throw new PermanentValidationError("Invalid URL target");
  }

  // Enforce normalized target.id so DB targetId matches Rust guest `sha256("{type}:{id}")` verbatim.
  const normalizedTarget = normalizeTargetId(signed.target.type, signed.target.id);
  if (signed.target.id !== normalizedTarget) {
    throw new PermanentValidationError("Target ID must be normalized");
  }

  if (signed.body.length === 0 || signed.body.length > MAX_BODY_LENGTH) {

    throw new PermanentValidationError(`Body must be 1–${MAX_BODY_LENGTH} characters`);

  }

  const maxSkewMs = opts.maxClockSkewMs ?? DEFAULT_CLOCK_SKEW_MS;
  const parsedCreated = parseStrictRfc3339Utc(signed.created_at);
  if (!parsedCreated || Math.abs(Date.now() - parsedCreated.epochMs) > maxSkewMs) {
    throw new PermanentValidationError("Comment timestamp outside allowed window");
  }

  const expectedParent = opts.parentProtocolId ?? null;
  const signedParent = signed.parent ?? null;
  if (expectedParent !== signedParent) {
    throw new PermanentValidationError("parentId mismatch with signed comment");
  }

  const expectedTargetHash = targetHash(signed.target.type, signed.target.id);

  if (signed.target_hash !== expectedTargetHash) {

    throw new PermanentValidationError("target_hash mismatch");

  }

  if (!verifyCommentSignature(signed)) {

    throw new PermanentValidationError("Invalid signature");

  }

  // H-13 / H-V4-14: Reject private TopNews boards (`a-rich-mans-news`) unconditionally for ALL
  // `url` targets regardless of `appId`, port, or percent-encoding.
  if (signed.target.type === "url") {
    if (isPrivateTopNewsBoardTarget(signed.target.id)) {
      throw new PermanentValidationError("Private board comments are not permitted on public protocol");
    }
    const urlCategoryTag = categoryTagFromTargetId(signed.target.id);
    const urlBoardInfo = urlCategoryTag ? resolveTopNewsBoardInfo(urlCategoryTag) : null;
    if (
      (urlCategoryTag && PRIVATE_TOPNEWS_BOARDS.has(urlCategoryTag.toLowerCase())) ||
      (urlBoardInfo && PRIVATE_TOPNEWS_BOARDS.has(urlBoardInfo.slug))
    ) {
      throw new PermanentValidationError("Private board comments are not permitted on public protocol");
    }
  }

  // Enforce TopNews app target structure, private-board block (C-1), and headline anti-spoofing (C-2, H-V3-5).
  const isHeadlineMirror = isTopNewsHeadlineTarget(signed.target.id, signed.client);
  if (opts.appId === "topnews" || isHeadlineMirror) {
    if (signed.target.type !== "url") {
      throw new PermanentValidationError("Invalid TopNews target URL");
    }
    const parsedTopNews = parseTopNewsTargetUrl(signed.target.id);
    if (!parsedTopNews) {
      throw new PermanentValidationError("Invalid TopNews target URL");
    }
    if (PRIVATE_TOPNEWS_BOARDS.has(parsedTopNews.boardSlug)) {
      throw new PermanentValidationError("Private board comments are not permitted on public protocol");
    }
    if (isHeadlineMirror) {
      if (opts.source === "solana_force_include") {
        throw new PermanentValidationError(
          "Headline root comments are not permitted via force-include",
        );
      }
      if (opts.appId !== "topnews" || parsedTopNews.kind !== "headline") {
        throw new PermanentValidationError("Invalid TopNews target URL");
      }
      if (signed.client.trim().toLowerCase() !== "topnews-headline") {
        throw new PermanentValidationError("Invalid TopNews target URL");
      }
      if (signedParent !== null) {
        throw new PermanentValidationError("Headline root cannot be a reply");
      }
      if (!opts.userId) {
        throw new PermanentValidationError("Authentication required for TopNews headline root");
      }
      if (
        !verifyOptionalHeadlineAttestation(opts.headlineAttestation, {
          targetId: signed.target.id,
          authorWallet: signed.author,
          body: signed.body,
          createdAt: signed.created_at,
          nonce: signed.nonce,
        })
      ) {
        throw new PermanentValidationError("Invalid headline attestation");
      }
      const existingHeadlineRoot = await prisma.protocolComment.findFirst({
        where: {
          appId: "topnews",
          targetHash: expectedTargetHash,
          hidden: false,
          authorDeletedAt: null,
        },
        select: { id: true },
      });
      if (existingHeadlineRoot) {
        throw new DuplicateCommentError("Headline root comment already exists");
      }
    }
  }

  const contentAddressedId = computeContentAddressedCommentId(signed);

  const duplicate = await prisma.protocolComment.findFirst({
    where: {
      OR: [
        { id: contentAddressedId },
        { signature: signed.signature },
        { authorWallet: signed.author, nonce: signed.nonce },
      ],
    },
    select: { id: true },
  });
  if (duplicate) {
    throw new DuplicateCommentError("Duplicate comment signature or nonce");
  }

  const app = await prisma.protocolApp.findUnique({ where: { id: opts.appId } });

  if (!app) throw new PermanentValidationError("Unknown appId");

  let humanityTier = 0;
  let reputation = 0;
  let shouldLinkWallet = false;
  let shouldSyncPrivyOwnerWallets = false;
  let isVerifiedExtKey = false;
  let authedUserPrivyDid: string | null = null;
  let authedUserSolWallet: string | null = null;
  let authedUserEthWallet: string | null = null;
  if (opts.userId) {
    const u = await prisma.user.findUnique({
      where: { id: opts.userId },
      select: {
        humanityTier: true,
        protocolReputationScore: true,
        walletAddress: true,
        ethWalletAddress: true,
        privyDid: true,
      },
    });
    if (!u) {
      throw new WalletOwnershipError("Authenticated user not found");
    }
    isVerifiedExtKey =
      Boolean(opts.verifiedExtPubkey) && opts.verifiedExtPubkey === signed.author;
    const ownsWallet =
      u.walletAddress === signed.author ||
      isVerifiedExtKey ||
      (await verifyPrivyUserOwnsSolanaWallet(u.privyDid, signed.author));
    if (!ownsWallet) {
      throw new WalletOwnershipError("Authenticated user does not own author wallet");
    }
    shouldLinkWallet = !u.walletAddress && !isVerifiedExtKey;
    shouldSyncPrivyOwnerWallets = isVerifiedExtKey && (!u.walletAddress || !u.ethWalletAddress);
    authedUserPrivyDid = u.privyDid;
    authedUserSolWallet = u.walletAddress;
    authedUserEthWallet = u.ethWalletAddress;
    humanityTier = u.humanityTier ?? 0;
    reputation = u.protocolReputationScore ?? 0;
  }

  // M-V4-02: Sync missing canonical owner wallet BEFORE gate check so delegated session
  // commenters pass token/NFT gates & Tier-2 wallet-age checks using their canonical wallet.
  if (opts.userId && shouldSyncPrivyOwnerWallets) {
    const synced = await syncMissingUserWalletsFromPrivy(
      opts.userId,
      authedUserPrivyDid,
      authedUserSolWallet,
      authedUserEthWallet,
    );
    authedUserSolWallet = synced.walletAddress;
    authedUserEthWallet = synced.ethWalletAddress;
  }

  const isDelegatedSigner = Boolean(
    isVerifiedExtKey && (!authedUserSolWallet || authedUserSolWallet !== signed.author),
  );
  const gateWallet = authedUserSolWallet ?? signed.author;

  const gate = await checkThreadGate({
    appId: opts.appId,
    targetHash: expectedTargetHash,
    humanityTier,
    reputation,
    authorWallet: gateWallet,
  });
  if (!gate.allowed) {
    // M-V4-03: Throw retryable error on transient RPC/DAS failure so force-include retries.
    if (gate.transient) {
      throw new Error(gate.reason ?? "Token balance check failed");
    }
    throw new PermanentValidationError(gate.reason ?? "Thread gate denied");
  }

  const commentKind = signed.comment_kind ?? "human";
  const agentDid = signed.agent_did?.trim() ?? null;
  if (commentKind === "agent") {
    if (!agentDid) throw new PermanentValidationError("agent_did required for agent comments");
    const policy = await getAppPolicy(opts.appId);
    if (!policy?.allowAgents) throw new PermanentValidationError("Agent comments not allowed for this app");
  } else if (commentKind !== "human") {
    throw new PermanentValidationError("Invalid comment_kind");
  }

  if (opts.userId && shouldLinkWallet) {
    await linkWalletToUser(opts.userId, signed.author);
  }

  if (opts.parentProtocolId) {
    const parent = await prisma.protocolComment.findFirst({
      where: {
        id: opts.parentProtocolId,
        appId: opts.appId,
        targetHash: expectedTargetHash,
      },
      select: { id: true },
    });

    if (!parent) throw new PermanentValidationError("Parent comment not found");
  }

  // Preserve verified public IPFS CID on `solana_force_include` so `cidHash` matches
  // the Community Indexer (vote/delete `comment_cid_hash` parity); otherwise compute a
  // deterministic local comment CID (`cpv1_<sha256>`) in <1ms with zero Pinata HTTP calls.
  const trimmedOverrideCid =
    opts.source === "solana_force_include" && typeof opts.overrideCid === "string"
      ? opts.overrideCid.trim()
      : "";
  const { cid, cidHash } =
    trimmedOverrideCid && isVerifiedPublicCidSafe(trimmedOverrideCid)
      ? { cid: trimmedOverrideCid, cidHash: cidHashFromCid(trimmedOverrideCid) }
      : computeLocalCidSafe(signed);

  if (!ipfs.verifyCidHash(cid, cidHash)) {
    throw new PermanentValidationError("CID hash mismatch");
  }

  const canonicalExtrasJson = serializeCanonicalExtrasSafe(signed);

  const categoryTag =
    signed.target.type === "url" ? categoryTagFromTargetId(signed.target.id) : null;
  const targetDomain = extractApexHostFromTarget(signed.target.type, signed.target.id);

  let row;
  try {
    row = await prisma.protocolComment.create({
      data: {
        id: contentAddressedId,
        appId: opts.appId,
        targetHash: expectedTargetHash,
        targetType: signed.target.type,
        targetId: signed.target.id,
        targetDomain,
        categoryTag,
        authorWallet: signed.author,
        isDelegatedSigner,
        userId: opts.userId ?? null,
        parentId: opts.parentProtocolId ?? null,
        cid,
        cidHash,
        signature: signed.signature,
        nonce: signed.nonce,
        body: signed.body,
        bodyFormat: signed.body_format,
        client: signed.client,
        commentKind,
        agentDid: commentKind === "agent" ? agentDid : null,
        commitmentStatus: "pending",
        arweaveTxId: opts.arweaveTxId ?? null,
        source: opts.source ?? "api",
        forceIncludeTxSig: opts.forceIncludeTxSig ?? null,
        signedCreatedAt: signed.created_at,
        ...(canonicalExtrasJson ? { canonicalExtrasJson } : {}),
      },
      select: { id: true },
    });
  } catch (err) {
    if ((err as { code?: string })?.code === "P2002") {
      const meta = (err as { meta?: { target?: unknown; constraint?: unknown } })?.meta;
      const metaStr = JSON.stringify(meta ?? "").toLowerCase();
      if (
        metaStr.includes("headline_root") ||
        (isHeadlineMirror && metaStr.includes("targethash"))
      ) {
        throw new DuplicateCommentError("Headline root comment already exists");
      }
      if (isHeadlineMirror) {
        const existingHeadline = await prisma.protocolComment
          .findFirst({
            where: {
              appId: "topnews",
              targetHash: expectedTargetHash,
              hidden: false,
              authorDeletedAt: null,
            },
            select: { id: true },
          })
          .catch(() => null);
        if (existingHeadline) {
          throw new DuplicateCommentError("Headline root comment already exists");
        }
      }
      throw new DuplicateCommentError("Duplicate comment signature or nonce");
    }
    throw err;
  }

  // M-V4-37 / M-V4-02: Schedule post-ingest reputation & wallet-age updates inside Next.js after().
  schedulePostIngestWork(
    () => bumpReputationOnComment(opts.userId, categoryTag, { commentKind }),
    "bumpReputationOnComment",
  );
  schedulePostIngestWork(
    () => maybeBumpWalletAgedTier(opts.userId, gateWallet),
    "maybeBumpWalletAgedTier",
  );

  return { id: row.id, cid, targetHash: expectedTargetHash };
}

export async function getThreadByTargetHash(
  appId: string,
  targetHashValue: string,
  opts?: { sort?: string; filter?: string; lens?: string },
): Promise<ProtocolCommentTreeNode[]> {
  const sort = (opts?.sort ?? "reputation") as ThreadSort;
  const filter = (opts?.filter ?? "all") as ThreadFilter;
  const lensRules = opts?.lens ? await getLensRules(appId, opts.lens) : null;

  const [rows, reported] = await Promise.all([
    prisma.protocolComment.findMany({
      where: { appId, targetHash: targetHashValue, hidden: false },
      orderBy: { createdAt: "asc" },
      take: 1000,
      select: COMMENT_NODE_SELECT,
    }),
    lensRules?.hideReported
      ? commentIdsWithOpenReports(appId, targetHashValue)
      : Promise.resolve(null),
  ]);

  const staked =
    rows.length > 0
      ? await prisma.protocolStakedClaim.findMany({
          where: {
            commentId: { in: rows.map((r) => r.id) },
            status: "active",
          },
          select: { commentId: true },
        })
      : [];
  const stakedIds = new Set(staked.map((s) => s.commentId));

  // Build full tree first, then apply lens & filter rules on the tree so orphaned replies
  // under lens filters are pruned rather than promoted to root comments (M-V4-14, L-V4-26).
  const tree = (await buildTree(rows as CommentRow[], stakedIds)) as TrustEnrichedNode[];

  const filtered = filterCommentTree(tree, filter, {
    minHumanityTier: lensRules?.minHumanityTier ?? null,
    minReputation: lensRules?.minReputation ?? null,
    excludedIds: reported,
  });

  sortCommentTree(filtered, sort);

  return filtered;
}

export async function getCommentById(commentId: string): Promise<ProtocolCommentTreeNode | null> {
  const row = await prisma.protocolComment.findUnique({
    where: { id: commentId },
    select: {
      ...COMMENT_NODE_SELECT,
      authorDeletedAt: true,
    },
  });

  if (!row || row.hidden || row.authorDeletedAt) return null;

  const children = await prisma.protocolComment.findMany({
    where: { parentId: commentId, hidden: false, authorDeletedAt: null },
    orderBy: { createdAt: "asc" },
    take: 500,
    select: COMMENT_NODE_SELECT,
  });

  const allRows = [row as CommentRow, ...(children as CommentRow[])];
  const [authorMap, signedCreatedAtByCid, badgeMap] = await Promise.all([
    resolveAuthorDisplaysBatch(allRows),
    resolveSignedCreatedAtByCid(allRows),
    computeAuthorBadgeSummariesBatch(
      allRows.map((r) => ({ userId: r.userId, walletAddress: r.authorWallet })),
      { includePrivy: false },
    ),
  ]);
  const node = rowToNodeSync(
    row as CommentRow,
    authorMap,
    undefined,
    signedCreatedAtByCid,
    badgeMap,
  );
  node.replies = (children as CommentRow[]).map((c) =>
    rowToNodeSync(c, authorMap, undefined, signedCreatedAtByCid, badgeMap),
  );

  return node;
}



export type SignedVoteContext = {
  signedVote?: CanonicalVoteV1;
  verifiedExtPubkey?: string | null;
};

export async function voteProtocolComment(
  commentId: string,
  userId: string,
  voteType: "up" | "down" | "retract",
  signedCtx?: SignedVoteContext,
): Promise<{ signed: boolean; changed: boolean }> {
  const requireSigned = process.env.REQUIRE_SIGNED_VOTES === "true";
  if (requireSigned && !signedCtx?.signedVote) {
    throw new Error("Signed vote payload required");
  }

  // Pre-fetch comment + voter so we can check Privy-linked wallets outside the DB transaction if needed
  const preComment = await prisma.protocolComment.findUnique({
    where: { id: commentId },
    select: {
      id: true,
      hidden: true,
      authorDeletedAt: true,
      userId: true,
      authorWallet: true,
      cidHash: true,
      user: { select: { privyDid: true } },
    },
  });
  if (!preComment || preComment.hidden || preComment.authorDeletedAt) {
    throw new Error("Comment not found");
  }

  const preVoter = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, walletAddress: true, privyDid: true },
  });

  const directSelfVote =
    preComment.userId === userId ||
    (preVoter?.walletAddress && preVoter.walletAddress === preComment.authorWallet) ||
    (signedCtx?.verifiedExtPubkey && signedCtx.verifiedExtPubkey === preComment.authorWallet);

  if (directSelfVote) {
    throw new Error("Cannot vote on your own comment");
  }

  if (
    (preComment.userId === null ||
      preComment.user?.privyDid?.startsWith("did:solana:force:")) &&
    preVoter?.privyDid &&
    (await verifyPrivyUserOwnsSolanaWallet(preVoter.privyDid, preComment.authorWallet))
  ) {
    throw new Error("Cannot vote on your own comment");
  }

  let signed = false;

  let changed: boolean;
  try {
    changed = await prisma.$transaction(async (tx) => {
      const comment = await tx.protocolComment.findUnique({
        where: { id: commentId },
        select: {
          id: true,
          hidden: true,
          authorDeletedAt: true,
          userId: true,
          authorWallet: true,
          cidHash: true,
        },
      });

      if (!comment || comment.hidden || comment.authorDeletedAt) {
        throw new Error("Comment not found");
      }

      const voter = await tx.user.findUnique({
        where: { id: userId },
        select: { id: true, walletAddress: true },
      });

      if (
        comment.userId === userId ||
        (voter?.walletAddress && voter.walletAddress === comment.authorWallet) ||
        (signedCtx?.verifiedExtPubkey && signedCtx.verifiedExtPubkey === comment.authorWallet)
      ) {
        throw new Error("Cannot vote on your own comment");
      }

      const value = voteType === "up" ? 1 : voteType === "down" ? -1 : 0;
      let signedFields: {
        voterWallet: string | null;
        signedPayloadJson: string | null;
        signedCreatedAt: string | null;
        signature: string | null;
        nonce: string | null;
        commitmentStatus: string;
        actionBatchId: null;
        leafIndex: null;
        leafHash: null;
      } = {
        voterWallet: null,
        signedPayloadJson: null,
        signedCreatedAt: null,
        signature: null,
        nonce: null,
        commitmentStatus: "legacy",
        actionBatchId: null,
        leafIndex: null,
        leafHash: null,
      };

      if (signedCtx?.signedVote) {
        const sv = signedCtx.signedVote;
        if (sv.comment_id !== commentId) {
          throw new Error("Signed vote comment_id mismatch");
        }
        if (sv.comment_cid_hash !== comment.cidHash) {
          throw new Error("Signed vote comment_cid_hash mismatch");
        }
        if (sv.value !== value) {
          throw new Error("Signed vote value mismatch");
        }
        if (!isTimestampWithinWindow(sv.created_at)) {
          throw new Error("Vote timestamp outside allowed window");
        }
        if (!verifySignedVote(sv)) {
          throw new Error("Invalid vote signature");
        }
        const allowedKeys = new Set<string>();
        if (voter?.walletAddress) allowedKeys.add(voter.walletAddress);
        if (signedCtx.verifiedExtPubkey) allowedKeys.add(signedCtx.verifiedExtPubkey);
        if (allowedKeys.size === 0 || !allowedKeys.has(sv.voter)) {
          throw new Error("Signed vote voter key not linked to authenticated session");
        }
        if (sv.voter === comment.authorWallet) {
          throw new Error("Cannot vote on your own comment");
        }
        const replayHit = await tx.protocolCommentVote.findFirst({
          where: {
            OR: [
              { signature: sv.signature },
              { voterWallet: sv.voter, nonce: sv.nonce },
            ],
          },
          select: { id: true },
        });
        if (replayHit) {
          throw new Error("Vote signature or nonce already used");
        }
        signed = true;
        signedFields = {
          voterWallet: sv.voter,
          signedPayloadJson: canonicalActionJson(sv),
          signedCreatedAt: sv.created_at,
          signature: sv.signature,
          nonce: sv.nonce,
          commitmentStatus: "pending",
          actionBatchId: null,
          leafIndex: null,
          leafHash: null,
        };
      }

      const existing = await tx.protocolCommentVote.findUnique({
        where: { userId_commentId: { userId, commentId } },
      });

      if (existing) {
        // Never allow an unsigned request to downgrade or erase an existing signed vote proof!
        if (!signed && (existing.commitmentStatus !== "legacy" || Boolean(existing.signature))) {
          throw new Error("Signed vote required to modify signed vote");
        }

        if (signed && signedCtx?.signedVote) {
          const sv = signedCtx.signedVote;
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
            const cmp = compareRfc3339Utc(sv.created_at, prevCreatedAt);
            const prevNonce = existing.nonce ?? "";
            if (cmp !== null) {
              if (cmp < 0 || (cmp === 0 && sv.nonce <= prevNonce)) {
                throw new Error("Stale vote timestamp or nonce");
              }
            } else {
              const nextTs = Date.parse(sv.created_at);
              const prevTs = Date.parse(prevCreatedAt);
              if (Number.isFinite(nextTs) && Number.isFinite(prevTs)) {
                if (nextTs < prevTs || (nextTs === prevTs && sv.nonce <= prevNonce)) {
                  throw new Error("Stale vote timestamp or nonce");
                }
              }
            }
          }
        }

        const prevVal = existing.voteType === "retract" ? 0 : existing.value;
        if (prevVal === value) {
          // Allow upgrading a previously unsigned ("legacy") vote to a cryptographically signed vote
          if (signed && existing.commitmentStatus === "legacy") {
            await tx.protocolCommentVote.updateMany({
              where: { id: existing.id, commitmentStatus: "legacy" },
              data: { voteType, value, source: "api", forceIncludeTxSig: null, ...signedFields },
            });
          }
          return false;
        }

        const scoreDelta = value - prevVal;
        const upDelta = (value === 1 ? 1 : 0) - (prevVal === 1 ? 1 : 0);
        const downDelta = (value === -1 ? 1 : 0) - (prevVal === -1 ? 1 : 0);

        const updated = await tx.protocolCommentVote.updateMany({
          where: { id: existing.id, value: existing.value, voteType: existing.voteType },
          data: { voteType, value, source: "api", forceIncludeTxSig: null, ...signedFields },
        });

        if (updated.count === 1 && (scoreDelta !== 0 || upDelta !== 0 || downDelta !== 0)) {
          await tx.protocolComment.update({
            where: { id: commentId },
            data: {
              upvotes: { increment: upDelta },
              downvotes: { increment: downDelta },
              score: { increment: scoreDelta },
            },
          });
        }
        return updated.count === 1;
      }

      // First vote on this comment: if retracting when no prior vote exists, record signed retract cleanly with 0 delta
      await tx.protocolCommentVote.create({
        data: { userId, commentId, voteType, value, ...signedFields },
      });

      if (value !== 0) {
        await tx.protocolComment.update({
          where: { id: commentId },
          data: {
            upvotes: { increment: value === 1 ? 1 : 0 },
            downvotes: { increment: value === -1 ? 1 : 0 },
            score: { increment: value },
          },
        });
      }
      return value !== 0;
    });
  } catch (err) {
    if ((err as { code?: string })?.code === "P2002") {
      throw new Error("Vote signature or nonce already used");
    }
    throw err;
  }

  return { signed, changed };
}

export async function deleteProtocolCommentByAuthor(
  commentId: string,
  userId: string,
  signedDelete: CanonicalDeleteV1,
  verifiedExtPubkey?: string | null,
): Promise<void> {
  if (signedDelete.comment_id !== commentId) {
    throw new Error("Signed delete comment_id mismatch");
  }
  if (!isTimestampWithinWindow(signedDelete.created_at)) {
    throw new Error("Delete timestamp outside allowed window");
  }
  if (!verifySignedDelete(signedDelete)) {
    throw new Error("Invalid delete signature");
  }

  await prisma.$transaction(async (tx) => {
    const comment = await tx.protocolComment.findUnique({
      where: { id: commentId },
      select: {
        id: true,
        userId: true,
        authorWallet: true,
        cidHash: true,
        authorDeletedAt: true,
      },
    });
    if (!comment) throw new Error("Comment not found");
    if (comment.authorDeletedAt) return;

    if (signedDelete.comment_cid_hash !== comment.cidHash) {
      throw new Error("Signed delete comment_cid_hash mismatch");
    }

    const user = await tx.user.findUnique({
      where: { id: userId },
      select: { id: true, walletAddress: true },
    });

    const allowedKeys = new Set<string>();
    if (user?.walletAddress) allowedKeys.add(user.walletAddress);
    if (verifiedExtPubkey) allowedKeys.add(verifiedExtPubkey);

    // C-7: Require `signedDelete.author === comment.authorWallet` unless ownership is
    // proven in DB via `comment.userId === userId`. Never let `verifiedExtPubkey` alone
    // satisfy ownership when the delete payload is signed by a different key (`user.walletAddress`).
    const isOwnerByUserId = comment.userId !== null && comment.userId === userId;
    const isDirectAuthorSigner = signedDelete.author === comment.authorWallet;

    if (!allowedKeys.has(signedDelete.author) || (!isOwnerByUserId && !isDirectAuthorSigner)) {
      throw new Error("Not authorized to delete this comment");
    }

    await tx.protocolComment.update({
      where: { id: commentId },
      data: {
        hidden: true,
        authorDeletedAt: new Date(),
        deletePayloadJson: canonicalActionJson(signedDelete),
        deleteSignature: signedDelete.signature,
        deleteCommitmentStatus: "pending",
      },
    });
  });
}



export async function reportProtocolComment(

  commentId: string,

  userId: string,

  reasonCode: number,

): Promise<void> {

  const comment = await prisma.protocolComment.findUnique({
    where: { id: commentId },
    select: { id: true, hidden: true },
  });

  if (!comment || comment.hidden) throw new Error("Comment not found");



  await prisma.protocolReport.upsert({

    where: { userId_commentId: { userId, commentId } },

    create: { commentId, userId, reasonCode, status: "open" },

    update: { reasonCode, status: "open" },

  });

}



export async function hideProtocolComment(

  commentId: string,

  adminDid: string,

  action: string,

  note?: string,

): Promise<void> {

  await prisma.$transaction([

    prisma.protocolComment.update({

      where: { id: commentId },

      data: { hidden: true, commitmentStatus: "hidden" },

    }),

    prisma.protocolModerationAction.create({

      data: { commentId, adminDid, action, note: note ?? null },

    }),

  ]);

}



export async function getRecentComments(input: {
  appId: string;
  category?: string | null;
  page?: number;
  limit?: number;
  sort?: "newest" | "reputation";
  includeReplies?: boolean;
  since?: Date | string | null;
  until?: Date | string | null;
}) {
  const rawPage =
    typeof input.page === "number" && Number.isFinite(input.page)
      ? Math.floor(input.page)
      : 1;
  // L-V4-14: Cap deep pagination to prevent multi-million-row OFFSET scans.
  const page = Math.min(50, Math.max(1, rawPage));

  const rawLimit =
    typeof input.limit === "number" && Number.isFinite(input.limit)
      ? Math.floor(input.limit)
      : 30;
  const limit = Math.min(Math.max(1, rawLimit), 100);
  const offset = (page - 1) * limit;

  const sort = input.sort ?? "newest";
  const canonicalCategory = input.category
    ? (canonicalizeCategoryTag(input.category) ?? input.category.trim().toLowerCase())
    : null;

  const parseOptionalDate = (val: Date | string | null | undefined): Date | undefined => {
    if (!val) return undefined;
    const d = val instanceof Date ? val : new Date(val);
    return Number.isNaN(d.getTime()) ? undefined : d;
  };
  const sinceDate = parseOptionalDate(input.since);
  const untilDate = parseOptionalDate(input.until);
  // L-V4-14: Reject invalid inverted date windows cleanly.
  if (sinceDate && untilDate && sinceDate.getTime() >= untilDate.getTime()) {
    return [];
  }
  const createdAtFilter =
    sinceDate || untilDate
      ? {
          ...(sinceDate ? { gte: sinceDate } : {}),
          ...(untilDate ? { lt: untilDate } : {}),
        }
      : undefined;

  const where = {
    appId: input.appId,
    hidden: false,
    ...(input.includeReplies ? {} : { parentId: null }),
    ...EXCLUDE_HEADLINE_MIRROR_WHERE,
    // M-V4-37: Exact equality uses the composite (appId, categoryTag, createdAt) B-tree index.
    ...(canonicalCategory ? { categoryTag: canonicalCategory } : {}),
    ...(createdAtFilter ? { createdAt: createdAtFilter } : {}),
  };

  // L-V4-14: Bound reputation window up to 1,000 rows so pagination beyond offset 200 works cleanly.
  const fetchLimit = sort === "reputation" ? Math.min(Math.max(offset + limit, limit * 4), 1000) : limit;
  if (sort === "reputation" && offset >= 1000) {
    return [];
  }

  const rows = await prisma.protocolComment.findMany({
    where,
    orderBy: { createdAt: "desc" },
    skip: sort === "newest" ? offset : 0,
    take: sort === "newest" ? limit : fetchLimit,
    select: {
      id: true,
      authorWallet: true,
      userId: true,
      parentId: true,
      body: true,
      createdAt: true,
      score: true,
      targetId: true,
      targetHash: true,
      categoryTag: true,
      cid: true,
      cidHash: true,
      signature: true,
      nonce: true,
      client: true,
      signedCreatedAt: true,
      commitmentStatus: true,
      onChainBatchId: true,
      commitTxSignature: true,
      leafIndex: true,
      leafHash: true,
      merkleRoot: true,
      merkleProof: true,
      arweaveTxId: true,
      source: true,
      forceIncludeTxSig: true,
      protocolBatch: {
        select: {
          arweaveTxId: true,
          leafCount: true,
        },
      },
      user: {
        select: {
          humanityTier: true,
          protocolReputationScore: true,
          walletAddress: true,
          ethWalletAddress: true,
        },
      },
    },
  });

  // M-29: Pre-sort and slice `rows` for `sort === "reputation"` BEFORE running batch
  // author/reply/badge/signedCreatedAt hydration so we never hydrate 1,000 rows for a 30-row page.
  const slicedRows =
    sort === "reputation"
      ? [...rows]
          .sort(
            (a, b) =>
              (b.user?.protocolReputationScore ?? 0) - (a.user?.protocolReputationScore ?? 0) ||
              b.score - a.score ||
              b.createdAt.getTime() - a.createdAt.getTime(),
          )
          .slice(offset, offset + limit)
      : rows;

  const rowIds = slicedRows.map((r) => r.id);
  const [authorMap, replyRows, badgeMap, signedCreatedAtByCid] = await Promise.all([
    resolveAuthorDisplaysBatch(slicedRows),
    rowIds.length > 0
      ? prisma.protocolComment.findMany({
          where: { parentId: { in: rowIds }, hidden: false },
          select: { id: true, parentId: true },
        })
      : Promise.resolve([]),
    computeAuthorBadgeSummariesBatch(
      slicedRows.map((r) => ({ userId: r.userId, walletAddress: r.authorWallet })),
      { includePrivy: false },
    ),
    resolveSignedCreatedAtByCid(slicedRows),
  ]);

  const repliesByParent = new Map<string, string[]>();
  for (const r of replyRows) {
    if (!r.parentId) continue;
    const list = repliesByParent.get(r.parentId) ?? [];
    list.push(r.id);
    repliesByParent.set(r.parentId, list);
  }

  return slicedRows.map((row) => {
    const authorOwnerWallet =
      row.user?.walletAddress ??
      row.user?.ethWalletAddress ??
      null;
    const authorUsername =
      authorMap.get(authorDisplayKey(row.authorWallet, row.userId)) ?? null;
    // Non-canonical display falls back to canonical owner wallet prefix before ephemeral signer key
    const author =
      authorUsername ?? (authorOwnerWallet ?? row.authorWallet).slice(0, 8);
    const badgeSummary = resolveBadgeSummary(
      badgeMap,
      row.userId,
      row.authorWallet,
      authorUsername,
      authorOwnerWallet,
    );
    const authorBadges = badgeSummary?.badges ?? [];
    const authorStreakDays = badgeSummary?.streakDays ?? 0;
    const authorHumanityVerified = badgeSummary?.humanityVerified ?? false;
    const authorGitcoinVerified = badgeSummary?.gitcoinVerified ?? false;
    const authorOg69Verified = badgeSummary?.og69Verified ?? false;
    const authorReputationUsdc = badgeSummary?.reputationUsdc ?? 0;
    const baseTier = row.user?.humanityTier ?? 0;
    const humanityTier =
      authorHumanityVerified || authorGitcoinVerified
        ? Math.max(baseTier, HUMANITY_TIER_VERIFIED_HUMAN)
        : baseTier;
    const merkleProof = Array.isArray(row.merkleProof)
      ? row.merkleProof.filter((x): x is string => typeof x === "string")
      : null;
    const arweaveTxId = row.arweaveTxId ?? row.protocolBatch?.arweaveTxId ?? null;
    return {
      _id: row.id,
      author,
      authorUsername,
      authorWallet: row.authorWallet,
      authorOwnerWallet,
      parentId: row.parentId,
      comment: row.body,
      createdAt: row.createdAt.toISOString(),
      points: row.score,
      replies: repliesByParent.get(row.id) ?? [],
      item: extractItemId(row.targetId),
      targetHash: row.targetHash,
      category: row.categoryTag ?? null,
      cid: row.cid,
      cidHash: row.cidHash,
      signature: row.signature,
      nonce: row.nonce,
      client: row.client,
      signedCreatedAt:
        row.signedCreatedAt ?? signedCreatedAtByCid.get(row.cid) ?? row.createdAt.toISOString(),
      contentAddressed: isContentAddressedCommentId(row.id),
      commitmentStatus: row.commitmentStatus,
      verifiedOnChain: row.commitmentStatus === "committed",
      humanityTier,
      authorReputation: row.user?.protocolReputationScore ?? 0,
      authorBadges,
      authorStreakDays,
      authorHumanityVerified,
      authorGitcoinVerified,
      authorOg69Verified,
      authorReputationUsdc,
      badges: authorBadges,
      streakDays: authorStreakDays,
      humanityVerified: authorHumanityVerified,
      gitcoinVerified: authorGitcoinVerified,
      og69Verified: authorOg69Verified,
      reputationUsdc: authorReputationUsdc,
      onChainBatchId: row.onChainBatchId?.toString() ?? null,
      commitTxSignature: row.commitTxSignature ?? null,
      leafIndex: row.leafIndex ?? null,
      leafHash: row.leafHash ?? null,
      merkleRoot: row.merkleRoot ?? null,
      merkleProof,
      treeSize: row.protocolBatch?.leafCount ?? null,
      arweaveTxId,
      arweaveUrl: arweaveTxId ? `https://arweave.net/${arweaveTxId}` : null,
      source: row.source ?? "api",
      forceIncludeTxSig: row.forceIncludeTxSig ?? null,
    };
  });
}

export function safeThreadUrl(targetId: string): string {
  const trimmed = targetId.trim();
  if (!trimmed || /[\x00-\x1f\x7f\\]/.test(trimmed)) return "";
  const rewriteHeadlinePath = (pathname: string): string =>
    pathname.replace(/\/headline\/([^/?#]+)/i, "/item/$1");
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) {
    return rewriteHeadlinePath(trimmed);
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return "";
    }
    return parsed.pathname.startsWith("/") && !parsed.pathname.startsWith("//")
      ? rewriteHeadlinePath(parsed.pathname)
      : "";
  } catch {
    return "";
  }
}

export async function getCommentsByUserId(userId: string) {
  const rows = await prisma.protocolComment.findMany({
    where: {
      userId,
      hidden: false,
      ...EXCLUDE_HEADLINE_MIRROR_WHERE,
    },
    orderBy: { createdAt: "desc" },
    take: 200,
    select: {
      id: true,
      body: true,
      createdAt: true,
      score: true,
      categoryTag: true,
      targetId: true,
      authorWallet: true,
      userId: true,
    },
  });

  const authorMap = await resolveAuthorDisplaysBatch(rows);

  return rows.map((row) => ({
    source: "commentprotocol" as const,
    id: row.id,
    body: row.body,
    createdAt: row.createdAt.toISOString(),
    score: row.score,
    category: row.categoryTag,
    threadTitle: row.targetId,
    threadUrl: safeThreadUrl(row.targetId),
    author:
      authorMap.get(authorDisplayKey(row.authorWallet, row.userId)) ??
      row.authorWallet.slice(0, 8),
  }));
}



export async function getCommentCountForTarget(appId: string, targetHash: string): Promise<number> {

  return prisma.protocolComment.count({

    where: { appId, targetHash, hidden: false },

  });

}



export async function getCommentCountsBatch(

  appId: string,

  targetHashes: string[],

): Promise<Record<string, number>> {

  if (targetHashes.length === 0) return {};

  const grouped = await prisma.protocolComment.groupBy({

    by: ["targetHash"],

    where: { appId, targetHash: { in: targetHashes }, hidden: false },

    _count: { _all: true },

  });

  const out: Record<string, number> = {};

  for (const g of grouped) {

    out[g.targetHash] = g._count._all;

  }

  return out;

}



function extractItemId(targetId: string): string {
  try {
    const parts = new URL(targetId).pathname.split("/").filter(Boolean);
    const idx = parts.findIndex((p) => p === "item" || p === "headline");
    if (idx >= 0 && parts[idx + 1]) return parts[idx + 1];
  } catch {
    // fall through
  }
  return "";
}

const ALLOWED_TARGET_TYPES = new Set<CommentTargetType>([
  "url",
  "domain",
  "solana_account",
  "token_mint",
  "nft_mint",
  "transaction",
  "dao_proposal",
  "app_thread",
]);
const ALLOWED_BODY_FORMATS = new Set(["plain_text", "markdown", "limited_markdown"]);
const ALLOWED_COMMENT_KINDS = new Set(["human", "agent"]);
const CONTROL_CHAR_RE = UNSAFE_SINGLE_LINE_RE;
const NONCE_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const FORBIDDEN_APP_CONTEXT_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isValidHttpUrlTarget(raw: string): boolean {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false;
    }
    if (parsed.port === "0" || (parsed.port !== "" && Number(parsed.port) === 0)) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function parseCanonicalComment(body: unknown): CanonicalCommentV1 | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;

  try {
    const serialized = JSON.stringify(body);
    if (Buffer.byteLength(serialized, "utf8") > MAX_COMMENT_JSON_BYTES) {
      return null;
    }
  } catch {
    return null;
  }

  const c = body as Partial<CanonicalCommentV1>;

  if (
    c.protocol !== "comment-protocol" ||
    c.schema !== "comment.v1" ||
    typeof c.author !== "string" ||
    !c.author ||
    c.author.length > 48 ||
    CONTROL_CHAR_RE.test(c.author) ||
    typeof c.signature !== "string" ||
    !c.signature ||
    c.signature.length > 96 ||
    CONTROL_CHAR_RE.test(c.signature) ||
    !isCanonicalBase58Ed25519Signature(c.signature)
  ) {
    return null;
  }

  if (
    typeof c.target !== "object" ||
    c.target === null ||
    typeof c.target.type !== "string" ||
    !ALLOWED_TARGET_TYPES.has(c.target.type as CommentTargetType) ||
    typeof c.target.id !== "string" ||
    c.target.id.length === 0 ||
    c.target.id.length > 2048 ||
    CONTROL_CHAR_RE.test(c.target.id) ||
    (c.target.type === "url" && !isValidHttpUrlTarget(c.target.id))
  ) {
    return null;
  }

  if (typeof c.target_hash !== "string" || !/^[a-f0-9]{64}$/.test(c.target_hash)) {
    return null;
  }

  if (
    c.parent !== null &&
    c.parent !== undefined &&
    (typeof c.parent !== "string" || c.parent.length > 128 || CONTROL_CHAR_RE.test(c.parent))
  ) {
    return null;
  }

  if (typeof c.body !== "string") {
    return null;
  }

  if (typeof c.body_format !== "string" || !ALLOWED_BODY_FORMATS.has(c.body_format)) {
    return null;
  }

  if (
    c.title !== undefined &&
    c.title !== null &&
    (typeof c.title !== "string" || c.title.length > 300 || CONTROL_CHAR_RE.test(c.title))
  ) {
    return null;
  }

  if (
    c.comment_kind !== undefined &&
    (typeof c.comment_kind !== "string" || !ALLOWED_COMMENT_KINDS.has(c.comment_kind))
  ) {
    return null;
  }

  if (
    c.agent_did !== undefined &&
    (typeof c.agent_did !== "string" || c.agent_did.length > 256 || CONTROL_CHAR_RE.test(c.agent_did))
  ) {
    return null;
  }

  if (typeof c.nonce !== "string" || !NONCE_RE.test(c.nonce)) {
    return null;
  }

  if (typeof c.created_at !== "string" || !parseStrictRfc3339Utc(c.created_at)) {
    return null;
  }

  if (
    typeof c.client !== "string" ||
    c.client.length === 0 ||
    c.client.length > 128 ||
    CONTROL_CHAR_RE.test(c.client)
  ) {
    return null;
  }

  if (
    c.language !== undefined &&
    (typeof c.language !== "string" ||
      c.language.length === 0 ||
      c.language.length > 32 ||
      CONTROL_CHAR_RE.test(c.language))
  ) {
    return null;
  }

  let safeAppContext: Record<string, unknown> | undefined;
  if (c.app_context !== undefined) {
    if (
      typeof c.app_context !== "object" ||
      c.app_context === null ||
      Array.isArray(c.app_context)
    ) {
      return null;
    }
    const rawCtx = c.app_context as Record<string, unknown>;
    for (const [k, v] of Object.entries(rawCtx)) {
      if (FORBIDDEN_APP_CONTEXT_KEYS.has(k)) return null;
      if (typeof v === "number" && !Number.isFinite(v)) return null;
    }
    try {
      // Strictly validates flat primitives, <= 32 keys, no prototype keys, <= 512 chars.
      // `stableStringifyAppContext` returns a JSON array of sorted `[k, v]` pairs; reconstruct a plain object.
      const normalizedCtxStr = stableStringifyAppContext(
        c.app_context as Record<string, string | number | boolean | null>,
      );
      const entries = JSON.parse(normalizedCtxStr) as unknown;
      if (!Array.isArray(entries)) return null;
      const obj: Record<string, unknown> = {};
      for (const entry of entries) {
        if (!Array.isArray(entry) || entry.length !== 2) return null;
        const [k, v] = entry;
        if (typeof k !== "string" || FORBIDDEN_APP_CONTEXT_KEYS.has(k)) return null;
        if (typeof v === "number" && !Number.isFinite(v)) return null;
        obj[k] = v;
      }
      safeAppContext = obj;
    } catch {
      return null;
    }
  }

  const normalized: CanonicalCommentV1 = {
    protocol: "comment-protocol",
    schema: "comment.v1",
    author: c.author,
    target: {
      type: c.target.type as CommentTargetType,
      id: c.target.id,
    },
    target_hash: c.target_hash,
    parent: c.parent ?? null,
    body: c.body,
    body_format: c.body_format as CanonicalCommentV1["body_format"],
    created_at: c.created_at,
    nonce: c.nonce,
    client: c.client,
    signature: c.signature,
    ...(c.title !== undefined ? { title: c.title } : {}),
    ...(c.language !== undefined ? { language: c.language } : {}),
    ...(safeAppContext !== undefined ? { app_context: safeAppContext } : {}),
    ...(c.comment_kind !== undefined ? { comment_kind: c.comment_kind } : {}),
    ...(c.agent_did !== undefined ? { agent_did: c.agent_did } : {}),
  };

  return normalized;
}



export { attachSignature };


