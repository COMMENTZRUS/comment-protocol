import crypto from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import net from "node:net";
import { encodeBase58 } from "@commentzrus/protocol-sdk";
import { isPrivateOrReservedIp } from "@/lib/ftdp/client";
import { prisma } from "@/lib/prisma";
import { redactRpcError } from "@/lib/protocol/rpc";
import {
  apexHostCandidates,
  hostMatchesDomain,
  stripWww,
  targetUrlMatchesHost,
} from "@/lib/hostname";
import {
  computeTopicHash,
  getDailyWindowForEpochDate,
  normalizeTopicKey,
  type PrizePoolTopicType,
} from "@/lib/prize-pools/config";
import { uploadJsonToArweave } from "@/lib/protocol/arweave";
import {
  parseStrictRfc3339Utc,
  verifySignedDelete,
  verifySignedVote,
  type CanonicalDeleteV1,
  type CanonicalVoteV1,
} from "@/lib/protocol/canonical-action";
import {
  computeContentAddressedCommentId,
  isContentAddressedCommentId,
  UNSAFE_SINGLE_LINE_RE,
} from "@/lib/protocol/canonical-comment";
import {
  categoryTagFromTargetId,
  isTopNewsHost,
  resolveTopNewsBoardInfo,
} from "@/lib/protocol/category";
import { pinJsonObject } from "@/lib/protocol/ipfs";
import {
  isCanonicalBase58Ed25519Signature,
  verifyCommentSignature,
} from "@/lib/protocol/signature";
import { sha256Hex } from "@/lib/protocol/target";

export type Risc0SignedCommentWitness = {
  comment_id: string;
  cid: string;
  cid_hash: string;
  protocol: string;
  schema: string;
  author: string;
  target: { type: string; id: string };
  target_hash: string;
  parent: string | null;
  body: string;
  created_at: string;
  nonce: string;
  client: string;
  signature: string;
};

export type Risc0SignedVoteWitness = {
  protocol: string;
  schema: string;
  voter: string;
  comment_id: string;
  comment_cid_hash: string;
  value: number;
  created_at: string;
  nonce: string;
  client: string;
  signature: string;
};

export type Risc0SignedDeleteWitness = {
  protocol: string;
  schema: string;
  author: string;
  comment_id: string;
  comment_cid_hash: string;
  created_at: string;
  nonce: string;
  client: string;
  signature: string;
};

export type Risc0TallyWitness = {
  epoch_date: string;
  pool_topic_type: "domain" | "topic" | "board";
  pool_topic_key: string;
  pool_topic_hash: number[];
  evm_bindings: Array<{
    solana_wallet: string;
    evm_address: number[];
    signature: string;
  }>;
  session_delegations: Array<{
    owner_wallet: string;
    session_pubkey: string;
    expires_at: string;
    signature: string;
    session_signature: string;
  }>;
  comments: Risc0SignedCommentWitness[];
  votes: Risc0SignedVoteWitness[];
  deletes: Risc0SignedDeleteWitness[];
};

export type DecodedJournalWinner = {
  wallet: string;
  evmAddress: string | null;
  score: bigint;
  commentCount: number;
};

export type DecodedTallyJournal = {
  epochYyyymmdd: number;
  epochDate: string;
  poolTopicHash: string;
  dailyVoteRoot: string;
  winnerCount: number;
  winners: DecodedJournalWinner[];
};

export type Risc0AnchoredProofSummary = {
  proofCid: string;
  proofArweaveTxId: string | null;
  imageId: string;
  proofMode: string;
  journalHash: string;
  claimDigest: string;
  dailyVoteRoot: string;
  winnerCount: number;
  winners: DecodedJournalWinner[];
  provingMs: number;
};

export type Risc0VerifyResult = {
  verified: boolean;
  reason: string;
  imageId?: string;
  journalHash?: string;
  dailyVoteRoot?: string;
  epochDate?: string;
  winnerCount?: number;
};

const HEX_EVEN_RE = /^[a-f0-9]+$/i;
const HEX_64_RE = /^[a-f0-9]{64}$/i;
const DB_QUERY_SKEW_BUFFER_MS = 15 * 60_000;
const JOURNAL_HEADER_LEN = 4 + 32 + 32 + 1; // 69 bytes
const JOURNAL_WINNER_SLOT_LEN = 32 + 20 + 8 + 4; // 64 bytes
const JOURNAL_MAX_TOP_N = 30;
export const JOURNAL_TOTAL_LEN =
  JOURNAL_HEADER_LEN + JOURNAL_MAX_TOP_N * JOURNAL_WINNER_SLOT_LEN; // 1,989 bytes

function isValidGuestHttpUrl(raw: string): boolean {
  try {
    const trimmed = raw.trim();
    if (!trimmed) return false;
    const u = new URL(trimmed);
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    if (u.username !== "" || u.password !== "") return false;
    if (u.port === "0" || (u.port !== "" && Number(u.port) === 0)) return false;
    const rest = trimmed.replace(/^https?:\/\//i, "");
    const authEnd = rest.search(/[/?#]/);
    const authority = authEnd >= 0 ? rest.slice(0, authEnd) : rest;
    if (
      !authority ||
      authority.includes("@") ||
      authority.includes("\\") ||
      /\s/.test(authority)
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function commentMatchesWitnessScope(params: {
  topicType: "domain" | "topic" | "board";
  normalizedScopeKey: string;
  boardInfo: ReturnType<typeof resolveTopNewsBoardInfo>;
  targetType: string;
  targetId: string;
  targetHash: string;
}): boolean {
  const { topicType, normalizedScopeKey, boardInfo, targetType, targetId, targetHash } = params;
  if (targetType === "url" && !isValidGuestHttpUrl(targetId)) {
    return false;
  }
  if (topicType === "topic") {
    return targetHash === normalizedScopeKey || targetId === normalizedScopeKey;
  }
  if (topicType === "domain") {
    const normDomain = stripWww(normalizedScopeKey);
    if (targetType === "domain") {
      return hostMatchesDomain(targetId, normDomain);
    }
    if (targetType === "url") {
      if (!targetUrlMatchesHost(targetId, normDomain)) return false;
      // Exclude TopNews board URLs from `domain:topnews.network` / `domain:toptop.network`
      // so ZK witness matches `ranking.ts` and `contracts/zk-tally` verbatim (M-V3-3).
      if (isTopNewsHost(normDomain) && categoryTagFromTargetId(targetId) !== null) {
        return false;
      }
      return true;
    }
    return false;
  }
  if (topicType === "board" && boardInfo) {
    if (targetType !== "url") return false;
    const urlCategory = categoryTagFromTargetId(targetId);
    return Boolean(urlCategory && urlCategory.toLowerCase() === boardInfo.categoryTag.toLowerCase());
  }
  return false;
}

/**
 * Locally parses and strictly verifies the 1,989-byte dual-chain RISC Zero journal
 * (`contracts/zk-tally/src/journal.rs`, big-endian integers) against expected witness
 * `epochDate`/`poolTopicHash` and prover-reported metadata so a tampered or mismatched
 * prover response is rejected before pinning or anchoring (L-V3-5).
 */
export function parseAndVerifyTallyJournal(
  journalHex: string,
  expected: {
    epochDate: string;
    poolTopicHash: number[] | Uint8Array | Buffer;
    reportedEpochDate?: string;
    reportedDailyVoteRoot?: string;
    reportedWinnerCount?: number;
  },
): DecodedTallyJournal {
  if (
    typeof journalHex !== "string" ||
    journalHex.length !== JOURNAL_TOTAL_LEN * 2 ||
    !HEX_EVEN_RE.test(journalHex)
  ) {
    throw new Error(
      `Invalid journalHex length: expected ${JOURNAL_TOTAL_LEN * 2} hex chars`,
    );
  }
  const buf = Buffer.from(journalHex, "hex");
  if (buf.length !== JOURNAL_TOTAL_LEN) {
    throw new Error("Invalid decoded journal byte length");
  }

  // [0..4] epoch_yyyymmdd (u32 big-endian, matching contracts/zk-tally/src/journal.rs)
  const epochYyyymmdd = buf.readUInt32BE(0);
  const year = Math.floor(epochYyyymmdd / 10_000);
  const month = Math.floor((epochYyyymmdd / 100) % 100);
  const day = epochYyyymmdd % 100;
  const epochDate = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  if (year < 2024 || year > 2100 || !getDailyWindowForEpochDate(epochDate)) {
    throw new Error(`Invalid Gregorian epoch_yyyymmdd in journal: ${epochYyyymmdd}`);
  }
  if (epochDate !== expected.epochDate) {
    throw new Error(
      `Journal epochDate mismatch: expected=${expected.epochDate} got=${epochDate}`,
    );
  }
  if (expected.reportedEpochDate && expected.reportedEpochDate !== epochDate) {
    throw new Error(
      `Prover reported epochDate mismatch: reported=${expected.reportedEpochDate} journal=${epochDate}`,
    );
  }

  // [4..36] pool_topic_hash
  const expectedTopicBuf = Buffer.from(expected.poolTopicHash);
  if (expectedTopicBuf.length !== 32) {
    throw new Error("Expected poolTopicHash must be 32 bytes");
  }
  const journalTopicBuf = buf.subarray(4, 36);
  if (!journalTopicBuf.equals(expectedTopicBuf)) {
    throw new Error("Journal pool_topic_hash mismatch against witness");
  }
  const poolTopicHash = journalTopicBuf.toString("hex");

  // [36..68] daily_vote_root
  const dailyVoteRoot = buf.subarray(36, 68).toString("hex");
  if (
    expected.reportedDailyVoteRoot &&
    expected.reportedDailyVoteRoot.trim().toLowerCase() !== dailyVoteRoot
  ) {
    throw new Error("Prover reported dailyVoteRoot mismatch against journal");
  }

  // [68] winner_count (0..=30)
  const winnerCount = buf.readUInt8(68);
  if (winnerCount > JOURNAL_MAX_TOP_N) {
    throw new Error(`Journal winnerCount exceeds ${JOURNAL_MAX_TOP_N}: ${winnerCount}`);
  }
  if (
    typeof expected.reportedWinnerCount === "number" &&
    expected.reportedWinnerCount !== winnerCount
  ) {
    throw new Error(
      `Prover reported winnerCount mismatch: reported=${expected.reportedWinnerCount} journal=${winnerCount}`,
    );
  }

  // Enforce zero-padding on all unused trailing winner slots
  const trailingStart = JOURNAL_HEADER_LEN + winnerCount * JOURNAL_WINNER_SLOT_LEN;
  for (let i = trailingStart; i < JOURNAL_TOTAL_LEN; i += 1) {
    if (buf[i] !== 0) {
      throw new Error("Non-zero trailing bytes in unused journal winner slots");
    }
  }

  const zero32 = Buffer.alloc(32);
  const zero20 = Buffer.alloc(20);
  const seenSol = new Set<string>();
  const seenEvm = new Set<string>();
  const winners: DecodedJournalWinner[] = [];

  for (let idx = 0; idx < winnerCount; idx += 1) {
    const off = JOURNAL_HEADER_LEN + idx * JOURNAL_WINNER_SLOT_LEN;
    const solBuf = buf.subarray(off, off + 32);
    const evmBuf = buf.subarray(off + 32, off + 52);
    const score = buf.readBigUInt64BE(off + 52);
    const commentCount = buf.readUInt32BE(off + 60);

    if (solBuf.equals(zero32)) {
      throw new Error(`Zero Solana pubkey in journal winner slot ${idx}`);
    }
    const wallet = encodeBase58(solBuf);
    if (seenSol.has(wallet)) {
      throw new Error(`Duplicate Solana pubkey in journal winner slot ${idx}`);
    }
    seenSol.add(wallet);

    let evmAddress: string | null = null;
    if (!evmBuf.equals(zero20)) {
      evmAddress = `0x${evmBuf.toString("hex")}`;
      if (seenEvm.has(evmAddress)) {
        throw new Error(`Duplicate EVM address in journal winner slot ${idx}`);
      }
      seenEvm.add(evmAddress);
    }

    if (score <= BigInt(0) || commentCount === 0) {
      throw new Error(`Non-positive score or commentCount in journal winner slot ${idx}`);
    }

    winners.push({ wallet, evmAddress, score, commentCount });
  }

  return {
    epochYyyymmdd,
    epochDate,
    poolTopicHash,
    dailyVoteRoot,
    winnerCount,
    winners,
  };
}

const PROVER_DNS_LOOKUP_TIMEOUT_MS = 3_000;

class ProverSecurityError extends Error {
  readonly reason: string;
  constructor(message: string, reason: string) {
    super(message);
    this.name = "ProverSecurityError";
    this.reason = reason;
  }
}

function isBlockedPrivateOrLoopbackHost(hostname: string): boolean {
  const clean = hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();
  if (!clean) return true;
  if (
    clean === "localhost" ||
    clean.endsWith(".localhost") ||
    clean.endsWith(".local") ||
    clean.endsWith(".internal") ||
    clean === "metadata.google.internal"
  ) {
    return true;
  }

  const ipVersion = net.isIP(clean);
  if (ipVersion !== 0) {
    return isPrivateOrReservedIp(clean);
  }
  return false;
}

/**
 * Resolves all DNS A/AAAA records for `RISC0_PROVER_URL` and blocks any private,
 * loopback, link-local, CGNAT, ULA, or IPv4-mapped IPv6 targets (M-V4-31).
 */
export async function validateProverBaseUrlDns(
  baseUrl: string,
  lookupImpl: typeof dnsLookup = dnsLookup,
): Promise<void> {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new ProverSecurityError("Invalid RISC0_PROVER_URL", "invalid_prover_url");
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();
  if (!host || isBlockedPrivateOrLoopbackHost(host)) {
    throw new ProverSecurityError(
      "Blocked private or loopback RISC0_PROVER_URL host",
      "blocked_prover_url",
    );
  }
  if (net.isIP(host) !== 0) {
    if (isPrivateOrReservedIp(host)) {
      throw new ProverSecurityError(
        "Blocked private or reserved RISC0_PROVER_URL IP",
        "blocked_prover_url",
      );
    }
    return;
  }

  let timer: NodeJS.Timeout | undefined;
  let records: Array<{ address: string; family: number }>;
  try {
    records = await Promise.race([
      lookupImpl(host, { all: true }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new ProverSecurityError("RISC0_PROVER_URL DNS lookup timed out", "blocked_prover_url")),
          PROVER_DNS_LOOKUP_TIMEOUT_MS,
        );
      }),
    ]);
  } catch (err) {
    if (err instanceof ProverSecurityError) throw err;
    throw new ProverSecurityError(
      "Failed to resolve RISC0_PROVER_URL hostname",
      "blocked_prover_url",
    );
  } finally {
    if (timer) clearTimeout(timer);
  }

  if (!Array.isArray(records) || records.length === 0) {
    throw new ProverSecurityError(
      "RISC0_PROVER_URL resolved to no IP addresses",
      "blocked_prover_url",
    );
  }
  for (const record of records) {
    if (!record?.address || isPrivateOrReservedIp(record.address)) {
      throw new ProverSecurityError(
        "Blocked RISC0_PROVER_URL resolving to private or reserved IP address",
        "blocked_prover_url",
      );
    }
  }
}

/**
 * Resolves `RISC0_EXPECTED_IMAGE_ID` and fails closed in production when unset or malformed (M-V4-30).
 */
function resolveExpectedImageId(): {
  expectedImageId: string | null;
  error?: string;
  reason?: string;
} {
  const raw = process.env.RISC0_EXPECTED_IMAGE_ID?.trim().toLowerCase() ?? "";
  if (!raw) {
    if (process.env.NODE_ENV === "production") {
      return {
        expectedImageId: null,
        error: "RISC0_EXPECTED_IMAGE_ID is required in production",
        reason: "risc0_expected_image_id_not_configured",
      };
    }
    return { expectedImageId: null };
  }
  if (!HEX_64_RE.test(raw)) {
    return {
      expectedImageId: null,
      error: "RISC0_EXPECTED_IMAGE_ID must be a 64-character hex digest",
      reason: "risc0_expected_image_id_invalid",
    };
  }
  return { expectedImageId: raw };
}

function getProverBaseUrl(): string | null {
  const raw = (process.env.RISC0_PROVER_URL ?? "").trim().replace(/\/+$/, "");
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.username || parsed.password) return null;
    const isProd = process.env.NODE_ENV === "production";
    if (isProd) {
      if (parsed.protocol !== "https:") return null;
    } else if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return null;
    }
    if (isBlockedPrivateOrLoopbackHost(parsed.hostname)) {
      return null;
    }
    return parsed.toString().replace(/\/+$/, "");
  } catch {
    return null;
  }
}

function getProverAuthToken(): string {
  return (
    process.env.RISC0_PROVER_API_KEY ||
    process.env.RISC0_PROVER_TOKEN ||
    ""
  ).trim();
}

export function isRisc0ProverConfigured(): boolean {
  return Boolean(getProverBaseUrl());
}

function buildProverHeaders(): Record<string, string> {
  const token = getProverAuthToken();
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
    headers["x-comment-protocol-prover-token"] = token;
  }
  return headers;
}

/**
 * Builds the exact `TallyWitness` expected by `contracts/zk-tally/methods/guest/src/main.rs`
 * from an epoch's signed `ProtocolComment`, signed `ProtocolCommentVote`, and signed author deletes.
 * Returns `null` if there are no signed protocol comments in the window.
 */
export async function buildPoolTallyWitness(params: {
  epochDate: string;
  topicType: PrizePoolTopicType;
  topicKey: string;
  since: Date;
  until: Date;
}): Promise<Risc0TallyWitness | null> {
  const { epochDate, topicType, topicKey, since, until } = params;
  if (topicType !== "domain" && topicType !== "topic" && topicType !== "board") {
    return null;
  }

  let normalizedScopeKey = normalizeTopicKey(topicType, topicKey);
  if (!normalizedScopeKey) return null;

  let boardInfo: ReturnType<typeof resolveTopNewsBoardInfo> = null;
  if (topicType === "board") {
    if (!normalizedScopeKey.startsWith("topnews:")) {
      return null;
    }
    boardInfo = resolveTopNewsBoardInfo(normalizedScopeKey.slice("topnews:".length));
    if (!boardInfo) {
      return null;
    }
    normalizedScopeKey = `topnews:${boardInfo.slug}`;
  } else if (topicType === "domain") {
    normalizedScopeKey = stripWww(normalizedScopeKey);
  }

  const normDomain = stripWww(normalizedScopeKey);
  const domainCandidates = apexHostCandidates(normDomain);

  const witnessSelect = {
    id: true,
    cid: true,
    cidHash: true,
    authorWallet: true,
    targetType: true,
    targetId: true,
    targetHash: true,
    parentId: true,
    categoryTag: true,
    body: true,
    bodyFormat: true,
    createdAt: true,
    signedCreatedAt: true,
    nonce: true,
    client: true,
    signature: true,
    hidden: true,
    authorDeletedAt: true,
    deletePayloadJson: true,
    votes: {
      where: {
        signedPayloadJson: { not: null },
      },
      select: {
        signedPayloadJson: true,
      },
    },
  } as const;

  // Exclude admin-hidden spam while retaining author-deleted comments with signed delete tombstones
  // so the ZK guest can still verify tombstones deterministically (M-5); cross-session deletes
  // without matching author/delegation are filtered below before admission (H-V3-7).
  const visibilityWhere = {
    OR: [{ hidden: false }, { deletePayloadJson: { not: null } }],
  };

  // Widen DB createdAt window by ±15 minutes to capture clock-skewed comments near the
  // 08:00 UTC boundary; exact signed `created_at` is still strictly filtered to `[since, until)` (M-V3-4).
  const dbSince = new Date(since.getTime() - DB_QUERY_SKEW_BUFFER_MS);
  const dbUntil = new Date(until.getTime() + DB_QUERY_SKEW_BUFFER_MS);

  const boardPathFilters = boardInfo
    ? [
        { targetId: { contains: `${boardInfo.pathPrefix}/`, mode: "insensitive" as const } },
        ...(boardInfo.legacyPathPrefixes ?? []).map((p) => ({
          targetId: { contains: `${p}/`, mode: "insensitive" as const },
        })),
      ]
    : [];

  const whereClause =
    topicType === "board" && boardInfo
      ? {
          AND: [
            visibilityWhere,
            {
              appId: "topnews",
              createdAt: { gte: dbSince, lt: dbUntil },
              OR: [
                { categoryTag: { equals: boardInfo.categoryTag, mode: "insensitive" as const } },
                ...boardPathFilters,
              ],
            },
          ],
        }
      : topicType === "topic"
        ? {
            AND: [
              visibilityWhere,
              {
                createdAt: { gte: dbSince, lt: dbUntil },
                OR: [{ targetHash: normalizedScopeKey }, { targetId: normalizedScopeKey }],
              },
            ],
          }
        : {
            AND: [
              visibilityWhere,
              {
                createdAt: { gte: dbSince, lt: dbUntil },
                // H-V4-28: Query indexed `targetDomain` + exact domain targets (plus narrow
                // legacy fallback for pre-backfill rows with `targetDomain: null`) so unrelated
                // URLs containing `normDomain` in query/path strings cannot exhaust MAX_SCANNED.
                OR: [
                  { targetDomain: normDomain },
                  { targetDomain: { endsWith: `.${normDomain}` } },
                  { targetType: "domain", targetId: { in: domainCandidates } },
                  {
                    targetType: "domain",
                    targetId: { endsWith: `.${normDomain}`, mode: "insensitive" as const },
                  },
                  {
                    targetDomain: null,
                    targetType: "url",
                    targetId: { startsWith: `https://${normDomain}`, mode: "insensitive" as const },
                  },
                  {
                    targetDomain: null,
                    targetType: "url",
                    targetId: { startsWith: `https://www.${normDomain}`, mode: "insensitive" as const },
                  },
                  {
                    targetDomain: null,
                    targetType: "url",
                    targetId: { startsWith: `http://${normDomain}`, mode: "insensitive" as const },
                  },
                  {
                    targetDomain: null,
                    targetType: "url",
                    targetId: { startsWith: `http://www.${normDomain}`, mode: "insensitive" as const },
                  },
                ],
              },
            ],
          };

  const PAGE_SIZE = 500;
  const MAX_SCANNED = 10_000;
  type WitnessCommentRow = Awaited<
    ReturnType<typeof prisma.protocolComment.findMany<{ select: typeof witnessSelect }>>
  >[number];

  const matchingComments: WitnessCommentRow[] = [];
  let cursorId: string | undefined;
  let scanned = 0;

  while (scanned < MAX_SCANNED) {
    const rawBatch = await prisma.protocolComment.findMany({
      where: whereClause,
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: PAGE_SIZE,
      ...(cursorId ? { cursor: { id: cursorId }, skip: 1 } : {}),
      select: witnessSelect,
    });
    if (rawBatch.length === 0) break;
    scanned += rawBatch.length;
    for (const c of rawBatch) {
      if (
        !commentMatchesWitnessScope({
          topicType,
          normalizedScopeKey,
          boardInfo,
          targetType: c.targetType,
          targetId: c.targetId,
          targetHash: c.targetHash,
        })
      ) {
        continue;
      }
      matchingComments.push(c);
    }
    if (rawBatch.length < PAGE_SIZE) break;
    cursorId = rawBatch[rawBatch.length - 1].id;
  }

  // H-V4-28: Fail closed instead of silently emitting truncated ZK tally witnesses.
  if (scanned >= MAX_SCANNED) {
    throw new Error(
      `[risc0-prover] Witness scan reached MAX_SCANNED=${MAX_SCANNED} for ${topicType}:${normalizedScopeKey} (${epochDate}); refusing to emit truncated ZK tally witness.`,
    );
  }

  if (matchingComments.length === 0) {
    return null;
  }

  // Hydrate exact original signed canonical fields (created_at / parent) from ProtocolIpfsBlob
  // only for legacy non-`cpv1_` CIDs; local `cpv1_` comments persist `signedCreatedAt` directly
  // on `ProtocolComment` and never write per-comment `ProtocolIpfsBlob` rows.
  const cids = matchingComments
    .map((c) => c.cid)
    .filter((cid): cid is string => Boolean(cid) && !cid.startsWith("cpv1_"));
  const blobs =
    cids.length > 0
      ? await prisma.protocolIpfsBlob.findMany({
          where: { cid: { in: cids } },
          select: { cid: true, json: true },
        })
      : [];
  const blobByCid = new Map(blobs.map((b) => [b.cid, b.json]));

  const comments: Risc0SignedCommentWitness[] = [];
  const votes: Risc0SignedVoteWitness[] = [];
  const deletes: Risc0SignedDeleteWitness[] = [];

  type ParsedCanonicalBlob = {
    protocol?: string;
    schema?: string;
    parent?: string | null;
    created_at?: string;
    target?: { type?: string; id?: string };
    target_hash?: string;
  };

  const sinceMs = since.getTime();
  const untilMs = until.getTime();

  for (const c of matchingComments) {
    let parsedCanonical: ParsedCanonicalBlob | null = null;
    const rawBlob = blobByCid.get(c.cid);
    if (rawBlob) {
      try {
        parsedCanonical = JSON.parse(rawBlob) as ParsedCanonicalBlob;
      } catch {
        parsedCanonical = null;
      }
    }

    const signedCreatedAt =
      parsedCanonical?.created_at || c.signedCreatedAt || c.createdAt.toISOString();
    const parsedCommentTs = parseStrictRfc3339Utc(signedCreatedAt);
    if (
      !parsedCommentTs ||
      parsedCommentTs.epochMs < sinceMs ||
      parsedCommentTs.epochMs >= untilMs
    ) {
      continue;
    }

    const witnessTarget = {
      type: parsedCanonical?.target?.type || c.targetType,
      id: parsedCanonical?.target?.id || c.targetId,
    };
    const witnessTargetHash = parsedCanonical?.target_hash || c.targetHash;
    const witnessProtocol = parsedCanonical?.protocol || "comment-protocol";
    const witnessSchema = parsedCanonical?.schema || "comment.v1";
    const witnessParent = parsedCanonical?.parent !== undefined ? parsedCanonical.parent : c.parentId;

    // Revalidate hydrated ProtocolIpfsBlob fields strictly against guest invariants (M-V3-3, C-V3-3).
    if (witnessProtocol !== "comment-protocol" || witnessSchema !== "comment.v1") {
      continue;
    }
    if (
      !c.id ||
      !c.cid ||
      UNSAFE_SINGLE_LINE_RE.test(c.id) ||
      UNSAFE_SINGLE_LINE_RE.test(c.cid) ||
      UNSAFE_SINGLE_LINE_RE.test(c.cidHash) ||
      UNSAFE_SINGLE_LINE_RE.test(c.authorWallet) ||
      UNSAFE_SINGLE_LINE_RE.test(witnessTarget.type) ||
      UNSAFE_SINGLE_LINE_RE.test(witnessTarget.id) ||
      UNSAFE_SINGLE_LINE_RE.test(witnessTargetHash) ||
      (witnessParent !== null && UNSAFE_SINGLE_LINE_RE.test(witnessParent)) ||
      UNSAFE_SINGLE_LINE_RE.test(signedCreatedAt) ||
      UNSAFE_SINGLE_LINE_RE.test(c.nonce) ||
      UNSAFE_SINGLE_LINE_RE.test(c.client) ||
      UNSAFE_SINGLE_LINE_RE.test(c.signature)
    ) {
      continue;
    }
    if (
      !commentMatchesWitnessScope({
        topicType,
        normalizedScopeKey,
        boardInfo,
        targetType: witnessTarget.type,
        targetId: witnessTarget.id,
        targetHash: witnessTargetHash,
      })
    ) {
      continue;
    }
    // Defensively skip legacy rows whose target_hash, cid_hash, or Ed25519 signature would fail guest verify_strict
    if (
      sha256Hex(`${witnessTarget.type}:${witnessTarget.id}`) !== witnessTargetHash ||
      sha256Hex(c.cid) !== c.cidHash
    ) {
      continue;
    }

    const witnessComment: Risc0SignedCommentWitness = {
      comment_id: c.id,
      cid: c.cid,
      cid_hash: c.cidHash,
      protocol: witnessProtocol,
      schema: witnessSchema,
      author: c.authorWallet,
      target: witnessTarget,
      target_hash: witnessTargetHash,
      parent: witnessParent,
      body: c.body,
      created_at: signedCreatedAt,
      nonce: c.nonce,
      client: c.client,
      signature: c.signature,
    };

    // H-2: The RISC Zero guest hardcodes `body_format: "plain_text"` and the 11 base signed fields
    // when computing `comment_id === sha256(canonical_comment_json(c))`. Verify exact content-addressed
    // ID equality against that exact guest object BEFORE admitting the comment so markdown/extra-field
    // comments never abort proving with `CommentIdMismatch`.
    const guest11FieldPlainTextObj = {
      protocol: "comment-protocol" as const,
      schema: "comment.v1" as const,
      author: witnessComment.author,
      target: witnessComment.target as { type: "url"; id: string },
      target_hash: witnessComment.target_hash,
      parent: witnessComment.parent,
      body: witnessComment.body,
      body_format: "plain_text" as const,
      created_at: witnessComment.created_at,
      nonce: witnessComment.nonce,
      client: witnessComment.client,
      signature: witnessComment.signature,
    };

    if (
      !isContentAddressedCommentId(c.id) ||
      computeContentAddressedCommentId(guest11FieldPlainTextObj) !== c.id ||
      !isCanonicalBase58Ed25519Signature(witnessComment.signature) ||
      !verifyCommentSignature(guest11FieldPlainTextObj)
    ) {
      continue;
    }

    // Parse and verify any author delete tombstone BEFORE admitting the comment into the witness.
    // For hidden or author-deleted comments, ONLY admit comment + tombstone if the delete is signed
    // by the comment's exact author key (so the ZK guest deterministically tombstones it instead of
    // re-admitting and scoring cross-session-deleted comments, H-V3-7).
    let verifiedDeleteForComment: Risc0SignedDeleteWitness | null = null;
    if (c.deletePayloadJson) {
      try {
        const parsed = JSON.parse(c.deletePayloadJson) as Partial<Risc0SignedDeleteWitness>;
        if (
          parsed.author &&
          parsed.comment_id === c.id &&
          parsed.comment_cid_hash === c.cidHash &&
          typeof parsed.created_at === "string" &&
          parsed.signature &&
          (parsed.protocol === undefined || parsed.protocol === "comment-protocol") &&
          (parsed.schema === undefined || parsed.schema === "delete.v1")
        ) {
          const parsedDelTs = parseStrictRfc3339Utc(parsed.created_at);
          if (parsedDelTs && parsedDelTs.epochMs < untilMs) {
            const deleteWitness: Risc0SignedDeleteWitness = {
              protocol: "comment-protocol",
              schema: "delete.v1",
              author: parsed.author,
              comment_id: parsed.comment_id,
              comment_cid_hash: parsed.comment_cid_hash,
              created_at: parsed.created_at,
              nonce: parsed.nonce || "",
              client: parsed.client || "web",
              signature: parsed.signature,
            };
            if (
              isCanonicalBase58Ed25519Signature(deleteWitness.signature) &&
              verifySignedDelete(deleteWitness as CanonicalDeleteV1) &&
              deleteWitness.author === c.authorWallet
            ) {
              verifiedDeleteForComment = deleteWitness;
            }
          }
        }
      } catch {
        /* skip malformed delete payload */
      }
    }

    if ((c.hidden || c.authorDeletedAt !== null) && !verifiedDeleteForComment) {
      continue;
    }

    comments.push(witnessComment);
    if (verifiedDeleteForComment) {
      deletes.push(verifiedDeleteForComment);
    }

    for (const v of c.votes) {
      if (!v.signedPayloadJson) continue;
      try {
        const parsed = JSON.parse(v.signedPayloadJson) as Partial<Risc0SignedVoteWitness>;
        if (
          parsed.voter &&
          parsed.comment_id &&
          parsed.comment_cid_hash &&
          (parsed.value === 1 || parsed.value === -1 || parsed.value === 0) &&
          typeof parsed.created_at === "string" &&
          parsed.signature &&
          (parsed.protocol === undefined || parsed.protocol === "comment-protocol") &&
          (parsed.schema === undefined || parsed.schema === "vote.v1")
        ) {
          const parsedVoteTs = parseStrictRfc3339Utc(parsed.created_at);
          if (!parsedVoteTs || parsedVoteTs.epochMs >= untilMs) continue;
          const voteWitness: Risc0SignedVoteWitness = {
            protocol: "comment-protocol",
            schema: "vote.v1",
            voter: parsed.voter,
            comment_id: parsed.comment_id,
            comment_cid_hash: parsed.comment_cid_hash,
            value: parsed.value,
            created_at: parsed.created_at,
            nonce: parsed.nonce || "",
            client: parsed.client || "web",
            signature: parsed.signature,
          };
          if (
            isCanonicalBase58Ed25519Signature(voteWitness.signature) &&
            verifySignedVote(voteWitness as CanonicalVoteV1)
          ) {
            votes.push(voteWitness);
          }
        }
      } catch {
        /* skip malformed legacy vote payload */
      }
    }
  }

  if (comments.length === 0) {
    return null;
  }

  const topicHashBuf = computeTopicHash(topicType, normalizedScopeKey);
  return {
    epoch_date: epochDate,
    pool_topic_type: topicType,
    pool_topic_key: normalizedScopeKey,
    pool_topic_hash: Array.from(topicHashBuf),
    evm_bindings: [],
    session_delegations: [],
    comments,
    votes,
    deletes,
  };
}

/**
 * Calls the self-hosted Railway `comment-protocol-risc0-prover` HTTP service (`POST /prove`),
 * pins the full cryptographic RISC Zero receipt to IPFS, and returns the compact proof summary
 * for inclusion in the Option 3 Daily Tally Receipt & Solana Memo v2 anchor.
 */
export async function proveDailyTallyViaRailway(
  witness: Risc0TallyWitness,
  opts?: { timeoutMs?: number; maxAttempts?: number },
): Promise<Risc0AnchoredProofSummary | null> {
  const baseUrl = getProverBaseUrl();
  if (!baseUrl) return null;

  // M-V4-30: Fail closed in production when RISC0_EXPECTED_IMAGE_ID is unset or malformed.
  const imageIdConfig = resolveExpectedImageId();
  if (imageIdConfig.error) {
    throw new ProverSecurityError(
      imageIdConfig.error,
      imageIdConfig.reason || "risc0_expected_image_id_not_configured",
    );
  }
  const expectedImageId = imageIdConfig.expectedImageId;

  // M-V4-31: Validate resolved DNS records against private/reserved IP ranges before fetching.
  await validateProverBaseUrlDns(baseUrl);

  // C-V4-11: Allow multi-pool callers (e.g. distribute-pools cron) to bound prove wait & retries.
  const rawTimeout =
    opts?.timeoutMs !== undefined
      ? opts.timeoutMs
      : Number(process.env.RISC0_PROVER_TIMEOUT_MS || 180_000);
  const timeoutMs =
    typeof rawTimeout === "number" && Number.isFinite(rawTimeout) && rawTimeout > 0
      ? Math.max(5_000, Math.min(300_000, Math.trunc(rawTimeout)))
      : 180_000;

  const rawAttempts =
    opts?.maxAttempts !== undefined
      ? opts.maxAttempts
      : Number(process.env.RISC0_PROVER_MAX_ATTEMPTS || 2);
  const maxAttempts =
    typeof rawAttempts === "number" && Number.isFinite(rawAttempts) && rawAttempts >= 1
      ? Math.max(1, Math.min(3, Math.trunc(rawAttempts)))
      : 2;

  let lastErr: unknown = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const res = await fetch(`${baseUrl}/prove`, {
        method: "POST",
        headers: buildProverHeaders(),
        body: JSON.stringify({ witness }),
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (!res.ok) {
        const errText = await res.text().catch(() => "");
        throw new Error(`RISC Zero prover HTTP ${res.status}: ${redactRpcError(errText.slice(0, 200))}`);
      }

      const data = (await res.json()) as {
        ok?: boolean;
        provingMs?: number;
        receipt?: {
          system?: string;
          proofMode?: string;
          imageId?: string;
          journalHex?: string;
          journalHash?: string;
          claimDigest?: string;
          seal?: string;
          dailyVoteRoot?: string;
          epochDate?: string;
          winnerCount?: number;
        };
      };

      const r = data?.receipt;
      if (
        !data?.ok ||
        !r ||
        r.system !== "risc0" ||
        typeof r.seal !== "string" ||
        !r.seal ||
        typeof r.imageId !== "string" ||
        !r.imageId ||
        typeof r.journalHex !== "string" ||
        typeof r.journalHash !== "string" ||
        !HEX_64_RE.test(r.journalHash)
      ) {
        throw new Error("Invalid receipt payload returned by comment-protocol-risc0-prover");
      }

      if (
        r.journalHex.length === 0 ||
        r.journalHex.length % 2 !== 0 ||
        !HEX_EVEN_RE.test(r.journalHex)
      ) {
        throw new Error("Invalid journalHex format returned by comment-protocol-risc0-prover");
      }

      const proofMode = (r.proofMode || "stark").trim().toLowerCase();
      if (process.env.NODE_ENV === "production" && proofMode === "dev") {
        throw new ProverSecurityError(
          "Refusing dev-mode RISC Zero proof in production",
          "dev_proof_rejected",
        );
      }

      const normalizedImageId = r.imageId.trim().toLowerCase();
      if (!HEX_64_RE.test(normalizedImageId)) {
        throw new ProverSecurityError(
          "Invalid RISC Zero imageId format returned by prover",
          "risc0_image_id_invalid",
        );
      }

      if (expectedImageId && normalizedImageId !== expectedImageId) {
        throw new ProverSecurityError(
          `RISC Zero imageId mismatch: expected=${expectedImageId} got=${normalizedImageId}`,
          "risc0_image_id_mismatch",
        );
      }

      const rawClaimDigest =
        typeof r.claimDigest === "string" ? r.claimDigest.trim().toLowerCase() : "";
      if (rawClaimDigest && !HEX_64_RE.test(rawClaimDigest)) {
        throw new ProverSecurityError(
          "Invalid claimDigest format returned by comment-protocol-risc0-prover",
          "invalid_claim_digest",
        );
      }
      if (!rawClaimDigest && process.env.NODE_ENV === "production") {
        throw new ProverSecurityError(
          "Missing claimDigest in RISC Zero prover receipt",
          "missing_claim_digest",
        );
      }
      const claimDigest = rawClaimDigest || r.journalHash.toLowerCase();

      // Sanity-check journalHash AND parse/verify canonical binary journal fields locally (L-V3-5)
      const computedHash = crypto
        .createHash("sha256")
        .update(Buffer.from(r.journalHex, "hex"))
        .digest("hex");
      if (computedHash !== r.journalHash.toLowerCase()) {
        throw new Error("Prover journalHash mismatch against journalHex");
      }

      const decodedJournal = parseAndVerifyTallyJournal(r.journalHex, {
        epochDate: witness.epoch_date,
        poolTopicHash: witness.pool_topic_hash,
        reportedEpochDate: r.epochDate,
        reportedDailyVoteRoot: r.dailyVoteRoot,
        reportedWinnerCount: r.winnerCount,
      });

      const proofArtifact = {
        version: 1,
        schema: "comment-protocol-risc0-proof.v1",
        system: "risc0",
        proofMode,
        imageId: normalizedImageId,
        epochDate: decodedJournal.epochDate,
        dailyVoteRoot: decodedJournal.dailyVoteRoot,
        winnerCount: decodedJournal.winnerCount,
        journalHash: r.journalHash.toLowerCase(),
        claimDigest,
        journalHex: r.journalHex,
        seal: r.seal,
        provingMs: data.provingMs ?? 0,
      };

      const [{ cid: proofCid }, proofArweave] = await Promise.all([
        pinJsonObject("comment-protocol-risc0-proof.v1", proofArtifact),
        uploadJsonToArweave("comment-protocol-risc0-proof.v1", proofArtifact, [
          { name: "Epoch-Date", value: proofArtifact.epochDate },
          { name: "Image-Id", value: proofArtifact.imageId },
          { name: "Journal-Hash", value: proofArtifact.journalHash },
        ]),
      ]);

      return {
        proofCid,
        proofArweaveTxId: proofArweave?.arweaveTxId ?? null,
        imageId: normalizedImageId,
        proofMode,
        journalHash: r.journalHash.toLowerCase(),
        claimDigest,
        dailyVoteRoot: decodedJournal.dailyVoteRoot,
        winnerCount: decodedJournal.winnerCount,
        winners: decodedJournal.winners,
        provingMs: data.provingMs ?? 0,
      };
    } catch (err) {
      if (err instanceof ProverSecurityError) {
        throw err;
      }
      lastErr = err;
      if (attempt < maxAttempts) {
        await new Promise((resolve) => setTimeout(resolve, 1_000 * attempt));
      }
    }
  }

  console.error(
    "[risc0-prover] Daily tally proof failed (continuing Option 3 anchor):",
    redactRpcError(lastErr),
  );
  return null;
}

/**
 * Cryptographically verifies a RISC Zero receipt seal against the Railway prover's `/verify` endpoint.
 */
export async function verifyDailyTallyProofViaRailway(params: {
  seal: string;
  journalHex?: string;
  imageId?: string;
}): Promise<Risc0VerifyResult> {
  const baseUrl = getProverBaseUrl();
  if (!baseUrl) {
    return {
      verified: false,
      reason: "risc0_prover_not_configured",
    };
  }

  // M-V4-30: Require RISC0_EXPECTED_IMAGE_ID in production and enforce exact match on /verify.
  const imageIdConfig = resolveExpectedImageId();
  if (imageIdConfig.error) {
    return {
      verified: false,
      reason: imageIdConfig.reason || "risc0_expected_image_id_not_configured",
    };
  }
  const expectedImageId = imageIdConfig.expectedImageId;
  const requestedImageId = params.imageId?.trim().toLowerCase() || undefined;
  if (requestedImageId && !HEX_64_RE.test(requestedImageId)) {
    return {
      verified: false,
      reason: "risc0_image_id_invalid",
    };
  }
  if (expectedImageId && requestedImageId && requestedImageId !== expectedImageId) {
    return {
      verified: false,
      reason: "risc0_image_id_mismatch",
    };
  }

  // M-V4-31: Validate resolved DNS records against private/reserved IP ranges before fetching.
  try {
    await validateProverBaseUrlDns(baseUrl);
  } catch (err) {
    return {
      verified: false,
      reason: err instanceof ProverSecurityError ? err.reason : "blocked_prover_url",
    };
  }

  const effectiveImageId = expectedImageId ?? requestedImageId;

  try {
    const res = await fetch(`${baseUrl}/verify`, {
      method: "POST",
      headers: buildProverHeaders(),
      body: JSON.stringify({
        seal: params.seal,
        ...(params.journalHex ? { journalHex: params.journalHex } : {}),
        ...(effectiveImageId ? { imageId: effectiveImageId } : {}),
      }),
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });

    if (!res.ok) {
      return {
        verified: false,
        reason: `prover_verify_http_${res.status}`,
      };
    }

    const data = (await res.json()) as Risc0VerifyResult;
    const returnedImageId =
      typeof data.imageId === "string" && data.imageId.trim()
        ? data.imageId.trim().toLowerCase()
        : undefined;

    if (Boolean(data.verified)) {
      if (expectedImageId && returnedImageId !== expectedImageId) {
        return {
          verified: false,
          reason: "risc0_image_id_mismatch",
          imageId: returnedImageId,
        };
      }
      if (requestedImageId && returnedImageId && returnedImageId !== requestedImageId) {
        return {
          verified: false,
          reason: "risc0_image_id_mismatch",
          imageId: returnedImageId,
        };
      }
    }

    return {
      verified: Boolean(data.verified),
      reason: data.reason || (data.verified ? "risc0_crypto_verified" : "rejected"),
      imageId: returnedImageId ?? data.imageId,
      journalHash: data.journalHash,
      dailyVoteRoot: data.dailyVoteRoot,
      epochDate: data.epochDate,
      winnerCount: data.winnerCount,
    };
  } catch (err) {
    return {
      verified: false,
      reason: redactRpcError(err) || "prover_verify_failed",
    };
  }
}
