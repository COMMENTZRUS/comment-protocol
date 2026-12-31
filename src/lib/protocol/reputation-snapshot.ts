import crypto from "node:crypto";
import {
  parseSolanaEd25519Keypair,
  rfc6962LeafHash,
  verifyRfc6962MerkleProof,
} from "@ftdp/da-anchor";
import { Keypair, PublicKey, Transaction } from "@solana/web3.js";
import { prisma } from "@/lib/prisma";
import { getRedis } from "@/lib/redis";
import { hasActiveGitcoinVerification } from "@/lib/poh/gitcoin-passport";
import { hasActiveHumanityVerification } from "@/lib/poh/humanity-protocol";
import { hasActiveWorldIdVerification } from "@/lib/poh/human-verification";
import { getUtcEpochDate } from "@/lib/prize-pools/config";
import {
  getPrivySolanaServerWallet,
  signAndSendSolanaTxViaPrivy,
} from "@/lib/privy-server-wallets";
import { createSolanaConnection, redactRpcError } from "@/lib/protocol/rpc";
import { prependPriorityFeeInstructions } from "@/lib/protocol/solana-priority-fee";
import { computeUserStreaksBatch } from "@/lib/streak";
import {
  buildRecordReputationSnapshotInstruction,
  buildSyncUserProfileFromSnapshotInstruction,
  findConfigPda,
  findReputationSnapshotPda,
  findUserProfilePda,
} from "./anchor-instructions";
import {
  arweaveTxUrl,
  fetchJsonFromArweaveDetailed,
  fetchWithSafeGatewayRedirects,
  uploadJsonToArweave,
} from "./arweave";
import { anchorSolanaMemo } from "./committer";
import { isSyntheticCid, pinJsonObject } from "./ipfs";
import {
  OG69_REPUTATION_BOOST_MICRO_USDC,
  base58ToBytes32,
  bytesToHex,
  compareBytes32Lex,
  computeSnapshotFlags,
  encodeReputationLeafV1,
  epochDateToYyyymmdd,
  expectedMerkleDepth,
  hexToBytes,
  isNonZeroBytes32,
  isReputationLeafPohEligible,
  verifyReputationLeafProofAsync,
} from "./reputation-leaf";
import { isValidSolanaPubkey } from "./signature";

const DEFAULT_TOPNEWS_API_URL = "https://topnews-api-production.up.railway.app";
export const TOPNEWS_FEED_TIMEOUT_MS = 20_000;
export const MIN_SNAPSHOT_FEED_SECRET_LENGTH = 24;
export const SNAPSHOT_USER_PAGE_SIZE = 2_000;
export const SNAPSHOT_AUX_CHUNK_SIZE = 2_000;
export const SNAPSHOT_ENTRY_CHUNK_SIZE = 1_000;
export const SNAPSHOT_LEAF_FETCH_PAGE_SIZE = 10_000;
export const SNAPSHOT_PROOF_CACHE_MAX_ENTRIES = 2;
export const SNAPSHOT_PROOF_CACHE_TTL_MS = 10 * 60 * 1_000;
export const SNAPSHOT_PROOF_MAX_CONCURRENT_BUILDS = 2;
export const SNAPSHOT_LEASE_TTL_SECONDS = 900;
export const SNAPSHOT_PERSISTING_STALE_MS = 15 * 60 * 1_000;
export const SNAPSHOT_LEASE_KEY_PREFIX = "reputation-snapshot:lease:";
const MAX_SNAPSHOT_MANIFEST_FETCH_BYTES = 200 * 1024 * 1024;
const ALLOWED_SNAPSHOT_IPFS_GATEWAY_HOSTS = [
  "gateway.pinata.cloud",
  "cloudflare-ipfs.com",
  "ipfs.io",
  "dweb.link",
  "w3s.link",
] as const;
const SNAPSHOT_IPFS_GATEWAYS: ReadonlyArray<(cid: string) => string> = [
  (cid) => `https://gateway.pinata.cloud/ipfs/${encodeURIComponent(cid)}`,
  (cid) => `https://cloudflare-ipfs.com/ipfs/${encodeURIComponent(cid)}`,
  (cid) => `https://ipfs.io/ipfs/${encodeURIComponent(cid)}`,
];
const VALID_IPFS_CID_RE = /^(Qm[1-9A-HJ-NP-Za-km-z]{44}|b[a-z2-7]{20,})$/;
const RELEASE_LEASE_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
end
return 0
`;
const HEX32_RE = /^[0-9a-f]{64}$/i;
const HEX77_RE = /^[0-9a-f]{154}$/i;
const MAX_SOLANA_MEMO_BYTES = 566;
const U32_MAX = 0xffffffff;
const I64_MIN = -(BigInt(1) << BigInt(63));
const I64_MAX = (BigInt(1) << BigInt(63)) - BigInt(1);
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

export interface ReputationSnapshotSummary {
  id: string;
  epochDate: string;
  epochYyyymmdd: number;
  reputationRoot: string;
  leafCount: number;
  totalKarma: string;
  totalReputationMicroUsdc: string;
  manifestCid: string | null;
  manifestCidHash: string | null;
  arweaveTxId: string | null;
  arweaveUrl: string | null;
  solanaTxSig: string | null;
  solscanUrl: string | null;
  solanaSlot: string | null;
  onChainSnapshotPda: string | null;
  status: string;
  createdAt: string;
  alreadyExisted?: boolean;
}

export interface WalletReputationProofEntry {
  walletAddress: string;
  ethWalletAddress: string | null;
  username: string | null;
  karma: string;
  protocolReputationScore: number;
  reputationMicroUsdc: string;
  reputationUsdc: number;
  commentCount: number;
  upvotesReceived: number;
  downvotesReceived: number;
  streakDays: number;
  flags: number;
  humanityVerified: boolean;
  gitcoinVerified: boolean;
  og69Verified: boolean;
  pohEligible: boolean;
  leafIndex: number;
  leafHex: string;
  leafHash: string;
  merkleProof: string[];
  syncedToPdaTxSig: string | null;
  syncedAt: string | null;
}

export interface WalletReputationProofResponse {
  wallet: string;
  ethWalletAddress: string | null;
  username: string | null;
  epochDate: string;
  epochYyyymmdd: number;
  reputationRoot: string;
  leafCount: number;
  leafIndex: number;
  leafHex: string;
  leafHash: string;
  merkleProof: string[];
  manifestCid: string | null;
  arweaveTxId: string | null;
  arweaveUrl: string | null;
  solanaTxSig: string | null;
  solscanUrl: string | null;
  onChainSnapshotPda: string | null;
  snapshot: ReputationSnapshotSummary;
  entry: WalletReputationProofEntry;
  metrics: {
    karma: string;
    protocolReputationScore: number;
    reputationMicroUsdc: string;
    reputationUsdc: number;
    commentCount: number;
    upvotesReceived: number;
    downvotesReceived: number;
    streakDays: number;
    flags: number;
    humanityVerified: boolean;
    gitcoinVerified: boolean;
    og69Verified: boolean;
    pohEligible: boolean;
  };
  syncedToPdaTxSig: string | null;
  syncedAt: string | null;
}

interface TopNewsFeedEntry {
  walletAddress?: unknown;
  ethWalletAddress?: unknown;
  username?: unknown;
  karma?: unknown;
  reputationMicroUsdc?: unknown;
  commentCount?: unknown;
  upvotesReceived?: unknown;
  downvotesReceived?: unknown;
  humanityVerified?: unknown;
  gitcoinVerified?: unknown;
  og69Verified?: unknown;
  streakDays?: unknown;
}

interface NormalizedTopNewsEntry {
  walletAddress: string;
  ethWalletAddress: string | null;
  username: string | null;
  karma: bigint;
  reputationMicroUsdc: bigint;
  commentCount: number;
  upvotesReceived: number;
  downvotesReceived: number;
  humanityVerified: boolean;
  gitcoinVerified: boolean;
  og69Verified: boolean;
  streakDays: number;
}

function getSolscanTxUrl(txSig: string | null | undefined): string | null {
  if (!txSig) return null;
  const rpc = (process.env.SOLANA_RPC_URL ?? "").toLowerCase();
  const suffix = rpc.includes("devnet") ? "?cluster=devnet" : "";
  return `https://solscan.io/tx/${encodeURIComponent(txSig)}${suffix}`;
}

function getCommentProtocolProgramId(): PublicKey | null {
  const raw = process.env.COMMENT_PROTOCOL_PROGRAM_ID?.trim();
  if (!raw) return null;
  try {
    return new PublicKey(raw);
  } catch {
    return null;
  }
}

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

function clampU32(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.min(U32_MAX, Math.floor(value));
}

function clampI64(value: bigint): bigint {
  if (value < I64_MIN) return I64_MIN;
  if (value > I64_MAX) return I64_MAX;
  return value;
}

function clampU64(value: bigint): bigint {
  // L-V4-11: Clamp non-negative BigInts persisted to PostgreSQL signed BIGINT to I64_MAX (2^63 - 1)
  if (value < BigInt(0)) return BigInt(0);
  if (value > I64_MAX) return I64_MAX;
  return value;
}

function chunkArray<T>(items: readonly T[], size = 5_000): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

function parseBigIntField(raw: unknown): bigint {
  if (typeof raw === "bigint") return raw;
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return BigInt(Math.trunc(raw));
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (/^-?\d+$/.test(trimmed)) {
      try {
        return BigInt(trimmed);
      } catch {
        return BigInt(0);
      }
    }
  }
  return BigInt(0);
}

function parseNonNegativeIntField(raw: unknown): number {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return clampU32(raw);
  }
  if (typeof raw === "string") {
    const n = Number(raw.trim());
    if (Number.isFinite(n)) return clampU32(n);
  }
  return 0;
}

function tryDecodeValidSolanaWallet(raw: unknown): {
  wallet: string;
  bytes: Uint8Array;
} | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || !isValidSolanaPubkey(trimmed)) return null;
  try {
    const bytes = base58ToBytes32(trimmed);
    if (!isNonZeroBytes32(bytes)) return null;
    return { wallet: trimmed, bytes };
  } catch {
    return null;
  }
}

function serializeSnapshotSummary(
  row: {
    id: string;
    epochDate: string;
    epochYyyymmdd: number;
    reputationRoot: string;
    leafCount: number;
    totalKarma: bigint;
    totalReputationMicroUsdc: bigint;
    manifestCid: string | null;
    manifestCidHash: string | null;
    arweaveTxId: string | null;
    solanaTxSig: string | null;
    solanaSlot: bigint | null;
    onChainSnapshotPda: string | null;
    status: string;
    createdAt: Date;
  },
  extra?: { alreadyExisted?: boolean },
): ReputationSnapshotSummary {
  return {
    id: row.id,
    epochDate: row.epochDate,
    epochYyyymmdd: row.epochYyyymmdd,
    reputationRoot: row.reputationRoot,
    leafCount: row.leafCount,
    totalKarma: row.totalKarma.toString(),
    totalReputationMicroUsdc: row.totalReputationMicroUsdc.toString(),
    manifestCid: row.manifestCid,
    manifestCidHash: row.manifestCidHash,
    arweaveTxId: row.arweaveTxId,
    arweaveUrl: row.arweaveTxId ? arweaveTxUrl(row.arweaveTxId) : null,
    solanaTxSig: row.solanaTxSig,
    solscanUrl: getSolscanTxUrl(row.solanaTxSig),
    solanaSlot: row.solanaSlot !== null ? row.solanaSlot.toString() : null,
    onChainSnapshotPda: row.onChainSnapshotPda,
    status: row.status,
    createdAt: row.createdAt.toISOString(),
    ...(extra?.alreadyExisted !== undefined
      ? { alreadyExisted: extra.alreadyExisted }
      : {}),
  };
}

export function resolveTopNewsFeedConfig(): {
  url: string;
  secret: string;
  secretSource: "TOPNEWS_SNAPSHOT_FEED_SECRET" | "L2_RANKING_SYNC_SECRET";
} | null {
  // H-V4-29: Never transmit CRON_SECRET outbound to external URLs; accept ONLY dedicated feed/sync secrets.
  const candidates: Array<{
    name: "TOPNEWS_SNAPSHOT_FEED_SECRET" | "L2_RANKING_SYNC_SECRET";
    value: string | undefined;
  }> = [
    { name: "TOPNEWS_SNAPSHOT_FEED_SECRET", value: process.env.TOPNEWS_SNAPSHOT_FEED_SECRET },
    { name: "L2_RANKING_SYNC_SECRET", value: process.env.L2_RANKING_SYNC_SECRET },
  ];

  let selected: {
    secret: string;
    secretSource: "TOPNEWS_SNAPSHOT_FEED_SECRET" | "L2_RANKING_SYNC_SECRET";
  } | null = null;
  const skippedShortVars: string[] = [];

  for (const candidate of candidates) {
    const trimmed = candidate.value?.trim() ?? "";
    if (!trimmed) continue;
    if (trimmed.length < MIN_SNAPSHOT_FEED_SECRET_LENGTH) {
      skippedShortVars.push(candidate.name);
      continue;
    }
    selected = { secret: trimmed, secretSource: candidate.name };
    break;
  }

  if (!selected) {
    if (skippedShortVars.length > 0) {
      console.error(
        "[reputation-snapshot] ALERT: TopNews snapshot feed secret rejected (<24 chars); TopNews feed skipped",
        JSON.stringify({
          alert: "topnews_snapshot_feed_misconfigured",
          reason: "secret_too_short",
          minLength: MIN_SNAPSHOT_FEED_SECRET_LENGTH,
          skippedVars: skippedShortVars,
        }),
      );
    } else if (process.env.NODE_ENV === "production") {
      console.error(
        "[reputation-snapshot] ALERT: TopNews snapshot feed is unconfigured in production (set TOPNEWS_SNAPSHOT_FEED_SECRET or L2_RANKING_SYNC_SECRET >= 24 chars); continuing with Comment Protocol data only",
        JSON.stringify({
          alert: "topnews_snapshot_feed_unconfigured",
          reason: "missing_secret",
          minLength: MIN_SNAPSHOT_FEED_SECRET_LENGTH,
        }),
      );
    }
    return null;
  }

  const baseRaw = (process.env.TOPNEWS_API_URL || DEFAULT_TOPNEWS_API_URL)
    .trim()
    .replace(/\/+$/, "");
  try {
    const parsed = new URL(baseRaw);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      if (process.env.NODE_ENV === "production") {
        console.error(
          "[reputation-snapshot] ALERT: Invalid TOPNEWS_API_URL protocol in production; TopNews feed skipped",
          JSON.stringify({
            alert: "topnews_snapshot_feed_misconfigured",
            reason: "invalid_url_protocol",
          }),
        );
      }
      return null;
    }
    const basePath = parsed.pathname.replace(/\/+$/, "");
    return {
      url: `${parsed.origin}${basePath}/pools/reputation-snapshot-feed`,
      secret: selected.secret,
      secretSource: selected.secretSource,
    };
  } catch {
    if (process.env.NODE_ENV === "production") {
      console.error(
        "[reputation-snapshot] ALERT: Invalid TOPNEWS_API_URL in production; TopNews feed skipped",
        JSON.stringify({
          alert: "topnews_snapshot_feed_misconfigured",
          reason: "invalid_url",
        }),
      );
    }
    return null;
  }
}

/**
 * Fetches cross-site TopNews user reputation metrics when configured.
 * Strictly fail-open (20s timeout) so Comment Protocol snapshot generation never stalls,
 * while emitting structured `console.error` alerts on non-2xx or fetch/timeout failures.
 */
async function fetchTopNewsSnapshotFeed(): Promise<Map<string, NormalizedTopNewsEntry>> {
  const out = new Map<string, NormalizedTopNewsEntry>();
  const cfg = resolveTopNewsFeedConfig();
  if (!cfg) return out;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TOPNEWS_FEED_TIMEOUT_MS);
  const startedAt = Date.now();

  try {
    const res = await fetch(cfg.url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${cfg.secret}`,
        Accept: "application/json",
      },
      redirect: "error",
      signal: controller.signal,
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      console.error(
        "[reputation-snapshot] ALERT: TopNews snapshot feed returned non-2xx; continuing fail-open with Comment Protocol data only",
        JSON.stringify({
          alert: "topnews_snapshot_feed_failed",
          reason: "non_2xx_response",
          status: res.status,
          url: cfg.url,
          secretSource: cfg.secretSource,
          durationMs: Date.now() - startedAt,
          timeoutMs: TOPNEWS_FEED_TIMEOUT_MS,
        }),
      );
      return out;
    }

    const body = (await res.json()) as { entries?: unknown };
    const entries = Array.isArray(body?.entries)
      ? (body.entries as TopNewsFeedEntry[])
      : [];

    for (const raw of entries) {
      const decoded = tryDecodeValidSolanaWallet(raw?.walletAddress);
      if (!decoded) continue;

      const wallet = decoded.wallet;
      const candidate: NormalizedTopNewsEntry = {
        walletAddress: wallet,
        ethWalletAddress:
          typeof raw.ethWalletAddress === "string" && raw.ethWalletAddress.trim()
            ? raw.ethWalletAddress.trim()
            : null,
        username:
          typeof raw.username === "string" && raw.username.trim()
            ? raw.username.trim()
            : null,
        karma: clampI64(parseBigIntField(raw.karma)),
        reputationMicroUsdc: clampU64(parseBigIntField(raw.reputationMicroUsdc)),
        commentCount: parseNonNegativeIntField(raw.commentCount),
        upvotesReceived: parseNonNegativeIntField(raw.upvotesReceived),
        downvotesReceived: parseNonNegativeIntField(raw.downvotesReceived),
        humanityVerified: raw.humanityVerified === true,
        gitcoinVerified: raw.gitcoinVerified === true,
        og69Verified: raw.og69Verified === true,
        streakDays: parseNonNegativeIntField(raw.streakDays),
      };

      const prev = out.get(wallet);
      if (!prev) {
        out.set(wallet, candidate);
      } else {
        out.set(wallet, {
          walletAddress: wallet,
          ethWalletAddress: prev.ethWalletAddress ?? candidate.ethWalletAddress,
          username: prev.username ?? candidate.username,
          karma: clampI64(prev.karma + candidate.karma),
          reputationMicroUsdc:
            prev.reputationMicroUsdc >= candidate.reputationMicroUsdc
              ? prev.reputationMicroUsdc
              : candidate.reputationMicroUsdc,
          commentCount: Math.max(prev.commentCount, candidate.commentCount),
          upvotesReceived: clampU32(prev.upvotesReceived + candidate.upvotesReceived),
          downvotesReceived: clampU32(
            prev.downvotesReceived + candidate.downvotesReceived,
          ),
          humanityVerified: prev.humanityVerified || candidate.humanityVerified,
          gitcoinVerified: prev.gitcoinVerified || candidate.gitcoinVerified,
          og69Verified: prev.og69Verified || candidate.og69Verified,
          streakDays: Math.max(prev.streakDays, candidate.streakDays),
        });
      }
    }
  } catch (err) {
    const isTimeout =
      err instanceof Error &&
      (err.name === "AbortError" || err.name === "TimeoutError");
    console.error(
      "[reputation-snapshot] ALERT: TopNews snapshot feed fetch failed; continuing fail-open with Comment Protocol data only",
      JSON.stringify({
        alert: "topnews_snapshot_feed_failed",
        reason: isTimeout ? "timeout" : "fetch_error",
        url: cfg.url,
        secretSource: cfg.secretSource,
        durationMs: Date.now() - startedAt,
        timeoutMs: TOPNEWS_FEED_TIMEOUT_MS,
        error: err instanceof Error ? err.message : String(err),
      }),
    );
  } finally {
    clearTimeout(timer);
  }

  return out;
}

function buildCompactReputationMemoPayload(params: {
  epochDate: string;
  reputationRoot: string;
  leafCount: number;
  manifestCid: string | null;
  arweaveTxId: string | null;
}): string {
  const base: Record<string, unknown> = {
    p: "cp",
    v: 1,
    t: "rep",
    e: params.epochDate,
    r: params.reputationRoot,
    n: params.leafCount,
  };

  if (params.manifestCid && params.arweaveTxId) {
    const withBoth = JSON.stringify({
      ...base,
      cid: params.manifestCid,
      ar: params.arweaveTxId,
    });
    if (Buffer.byteLength(withBoth, "utf8") <= MAX_SOLANA_MEMO_BYTES) {
      return withBoth;
    }
  }
  if (params.manifestCid) {
    const withCid = JSON.stringify({ ...base, cid: params.manifestCid });
    if (Buffer.byteLength(withCid, "utf8") <= MAX_SOLANA_MEMO_BYTES) {
      return withCid;
    }
  }
  if (params.arweaveTxId) {
    const withAr = JSON.stringify({ ...base, ar: params.arweaveTxId });
    if (Buffer.byteLength(withAr, "utf8") <= MAX_SOLANA_MEMO_BYTES) {
      return withAr;
    }
  }
  return JSON.stringify(base);
}

/**
 * Optional on-chain `record_reputation_snapshot` PDA write on the `comment-protocol` program.
 * Activated ONLY when `REPUTATION_PDA_SYNC_ENABLED === "true"`. Fails gracefully if the
 * program is not upgraded yet or admin signer is unavailable.
 */
export class SnapshotRootConflictError extends Error {
  readonly status = 409;
  constructor(message: string) {
    super(message);
    this.name = "SnapshotRootConflictError";
  }
}

export class SnapshotInProgressError extends Error {
  readonly status = 503;
  readonly retryAfterSeconds = 30;
  constructor(epochDate: string, detail?: string) {
    super(
      detail ??
        `ReputationSnapshot for ${epochDate} is currently being persisted by another worker; retry shortly`,
    );
    this.name = "SnapshotInProgressError";
  }
}

export class SnapshotProofBusyError extends Error {
  readonly status = 503;
  readonly retryAfterSeconds = 5;
  constructor(
    message = "Reputation snapshot proof builder is temporarily busy; retry shortly",
  ) {
    super(message);
    this.name = "SnapshotProofBusyError";
  }
}

/**
 * Exact on-chain layout of `comment-protocol` `ReputationSnapshot` PDA (`state.rs`):
 * `8 (Anchor disc) + 32 (config) + 32 (authority) + 4 (epoch_yyyymmdd) = 76` bytes before
 * `reputation_root: [u8; 32]`; total length = 153 bytes (C-V4-09).
 */
export const ONCHAIN_SNAPSHOT_ROOT_OFFSET = 76;
export const ONCHAIN_SNAPSHOT_MIN_LEN = 153;
const REPUTATION_SNAPSHOT_ACCOUNT_DISC = crypto
  .createHash("sha256")
  .update("account:ReputationSnapshot")
  .digest()
  .subarray(0, 8);

function isReputationPdaSyncEnabled(): boolean {
  return (process.env.REPUTATION_PDA_SYNC_ENABLED || "").trim().toLowerCase() === "true";
}

/**
 * Inspects any existing on-chain `ReputationSnapshot` PDA for `epochYyyymmdd` BEFORE
 * pinning IPFS/Arweave or anchoring SPL Memo so root conflicts fail fast with 409 (C-V4-09, M-V4-24).
 */
async function precheckOnChainSnapshotPdaConflict(params: {
  epochYyyymmdd: number;
  reputationRootHex: string;
  force?: boolean;
}): Promise<{ existingPda: string | null }> {
  if (!isReputationPdaSyncEnabled()) {
    return { existingPda: null };
  }
  const programId = getCommentProtocolProgramId();
  if (!programId) return { existingPda: null };

  const configPda = findConfigPda(programId);
  const snapshotPda = findReputationSnapshotPda(
    programId,
    configPda,
    params.epochYyyymmdd,
  );
  try {
    const connection = createSolanaConnection("confirmed", 15_000);
    const existing = await connection.getAccountInfo(snapshotPda);
    if (existing && existing.owner.equals(programId)) {
      if (
        existing.data.length >= ONCHAIN_SNAPSHOT_MIN_LEN &&
        existing.data.subarray(0, 8).equals(REPUTATION_SNAPSHOT_ACCOUNT_DISC)
      ) {
        const onChainRootHex = Buffer.from(
          existing.data.subarray(
            ONCHAIN_SNAPSHOT_ROOT_OFFSET,
            ONCHAIN_SNAPSHOT_ROOT_OFFSET + 32,
          ),
        )
          .toString("hex")
          .toLowerCase();
        if (onChainRootHex !== params.reputationRootHex.toLowerCase()) {
          throw new SnapshotRootConflictError(
            `Immutable on-chain ReputationSnapshot PDA (${snapshotPda.toBase58()}) already exists for epoch ${params.epochYyyymmdd} with root ${onChainRootHex}, refusing overwrite with mismatched root ${params.reputationRootHex}`,
          );
        }
      } else if (params.force) {
        throw new SnapshotRootConflictError(
          `Immutable on-chain ReputationSnapshot PDA (${snapshotPda.toBase58()}) already exists for epoch ${params.epochYyyymmdd} with unexpected layout (len=${existing.data.length}); refusing force overwrite`,
        );
      }
      return { existingPda: snapshotPda.toBase58() };
    }
    return { existingPda: null };
  } catch (err) {
    if (err instanceof SnapshotRootConflictError) throw err;
    console.warn(
      "[reputation-snapshot] precheck on-chain PDA skipped:",
      redactRpcError(err),
    );
    return { existingPda: null };
  }
}

async function maybeRecordOnChainCommentProtocolSnapshotPda(params: {
  epochYyyymmdd: number;
  reputationRootHex: string;
  manifestCidHashHex: string;
  leafCount: number;
  force?: boolean;
}): Promise<{ pda: string; txSig: string | null } | null> {
  if (!isReputationPdaSyncEnabled()) {
    return null;
  }
  const programId = getCommentProtocolProgramId();
  if (!programId) return null;

  const privyWallet = getPrivySolanaServerWallet();
  const fallbackKeypair = privyWallet ? null : loadFallbackCommitterKeypair();
  if (!privyWallet && !fallbackKeypair) return null;

  const adminPubkey = privyWallet
    ? new PublicKey(privyWallet.address)
    : fallbackKeypair!.publicKey;
  const configPda = findConfigPda(programId);
  const snapshotPda = findReputationSnapshotPda(
    programId,
    configPda,
    params.epochYyyymmdd,
  );

  try {
    const connection = createSolanaConnection("confirmed", 20_000);
    const existing = await connection.getAccountInfo(snapshotPda);
    if (existing && existing.owner.equals(programId)) {
      // C-V4-09: Verify exact 153-byte minimum length, 8-byte Anchor discriminator, and root at offset 76
      if (
        existing.data.length >= ONCHAIN_SNAPSHOT_MIN_LEN &&
        existing.data.subarray(0, 8).equals(REPUTATION_SNAPSHOT_ACCOUNT_DISC)
      ) {
        const onChainRootHex = Buffer.from(
          existing.data.subarray(
            ONCHAIN_SNAPSHOT_ROOT_OFFSET,
            ONCHAIN_SNAPSHOT_ROOT_OFFSET + 32,
          ),
        )
          .toString("hex")
          .toLowerCase();
        if (onChainRootHex !== params.reputationRootHex.toLowerCase()) {
          throw new SnapshotRootConflictError(
            `Immutable on-chain ReputationSnapshot PDA (${snapshotPda.toBase58()}) already exists for epoch ${params.epochYyyymmdd} with root ${onChainRootHex}, refusing overwrite with mismatched root ${params.reputationRootHex}`,
          );
        }
      } else if (params.force) {
        throw new SnapshotRootConflictError(
          `Immutable on-chain ReputationSnapshot PDA (${snapshotPda.toBase58()}) already exists for epoch ${params.epochYyyymmdd}; refusing force overwrite`,
        );
      }
      return { pda: snapshotPda.toBase58(), txSig: null };
    }

    const ix = buildRecordReputationSnapshotInstruction({
      programId,
      configPda,
      admin: adminPubkey,
      reputationSnapshotPda: snapshotPda,
      epochYyyymmdd: params.epochYyyymmdd,
      reputationRoot: hexToBytes(params.reputationRootHex, 32),
      manifestCidHash: hexToBytes(params.manifestCidHashHex, 32),
      leafCount: params.leafCount,
    });

    let pdaTxSig: string | null = null;
    if (privyWallet) {
      pdaTxSig = await signAndSendSolanaTxViaPrivy(new Transaction().add(ix), connection, {
        computeUnitLimit: 120_000,
      });
    } else {
      const tx = new Transaction().add(ix);
      // L-V4-02: Prepend dynamic priority fees BEFORE fetching latest blockhash
      await prependPriorityFeeInstructions(tx, {
        rpcUrl: connection.rpcEndpoint,
        feePayer: fallbackKeypair!.publicKey,
        computeUnitLimit: 120_000,
      });
      const { blockhash, lastValidBlockHeight } =
        await connection.getLatestBlockhash("confirmed");
      tx.feePayer = fallbackKeypair!.publicKey;
      tx.recentBlockhash = blockhash;
      tx.lastValidBlockHeight = lastValidBlockHeight;
      tx.sign(fallbackKeypair!);
      const sig = await connection.sendRawTransaction(tx.serialize(), {
        skipPreflight: false,
        preflightCommitment: "confirmed",
      });
      const conf = await connection.confirmTransaction(
        { signature: sig, blockhash, lastValidBlockHeight },
        "confirmed",
      );
      if (conf.value.err) {
        throw new Error(
          `record_reputation_snapshot failed on-chain (${sig}): ${JSON.stringify(conf.value.err)}`,
        );
      }
      pdaTxSig = sig;
    }

    return { pda: snapshotPda.toBase58(), txSig: pdaTxSig };
  } catch (err) {
    if (err instanceof SnapshotRootConflictError) {
      throw err;
    }
    console.warn(
      "[reputation-snapshot] record_reputation_snapshot PDA sync skipped (program may not be upgraded yet):",
      redactRpcError(err),
    );
    return null;
  }
}

interface CachedSnapshotMerkleTree {
  snapshotId: string;
  reputationRoot: string;
  leafCount: number;
  /** Single flat Uint8Array storing all RFC-6962 layers contiguously (32 bytes per node). */
  nodes: Uint8Array;
  layerOffsets: number[];
  layerLengths: number[];
  expiresAt: number;
}

const snapshotTreeCache = new Map<string, CachedSnapshotMerkleTree>();
const snapshotTreeInFlight = new Map<string, Promise<CachedSnapshotMerkleTree>>();
let activeSnapshotTreeBuilds = 0;

export function clearSnapshotProofCache(): void {
  snapshotTreeCache.clear();
  snapshotTreeInFlight.clear();
  activeSnapshotTreeBuilds = 0;
}

export function invalidateSnapshotProofCache(snapshotId: string): void {
  if (snapshotId) {
    snapshotTreeCache.delete(snapshotId);
  }
}

export function getSnapshotProofCacheStats(): {
  cacheSize: number;
  maxEntries: number;
  activeBuilds: number;
  maxConcurrentBuilds: number;
} {
  return {
    cacheSize: snapshotTreeCache.size,
    maxEntries: SNAPSHOT_PROOF_CACHE_MAX_ENTRIES,
    activeBuilds: activeSnapshotTreeBuilds,
    maxConcurrentBuilds: SNAPSHOT_PROOF_MAX_CONCURRENT_BUILDS,
  };
}

function buildFlatRfc6962MerkleTree(
  leafBytesFlat: Uint8Array,
  leafCount: number,
): {
  rootHex: string;
  nodes: Uint8Array;
  layerOffsets: number[];
  layerLengths: number[];
} {
  if (leafCount <= 0 || leafBytesFlat.byteLength < leafCount * 32) {
    throw new Error("Cannot build Merkle tree with zero leaves");
  }

  const layerLengths: number[] = [];
  const layerOffsets: number[] = [];
  let count = leafCount;
  let totalNodes = 0;
  while (true) {
    layerOffsets.push(totalNodes);
    layerLengths.push(count);
    totalNodes += count;
    if (count === 1) break;
    count = Math.ceil(count / 2);
  }

  const nodes = new Uint8Array(totalNodes * 32);
  nodes.set(leafBytesFlat.subarray(0, leafCount * 32), 0);

  const pairBuf = Buffer.allocUnsafe(65);
  pairBuf[0] = 0x01;

  for (let level = 0; level < layerLengths.length - 1; level++) {
    const prevLen = layerLengths[level];
    const prevBase = layerOffsets[level];
    const nextBase = layerOffsets[level + 1];
    let outIdx = 0;
    for (let i = 0; i < prevLen; i += 2) {
      const leftOff = (prevBase + i) * 32;
      const rightOff = (prevBase + (i + 1 < prevLen ? i + 1 : i)) * 32;
      pairBuf.set(nodes.subarray(leftOff, leftOff + 32), 1);
      pairBuf.set(nodes.subarray(rightOff, rightOff + 32), 33);
      const digest = crypto.createHash("sha256").update(pairBuf).digest();
      nodes.set(digest, (nextBase + outIdx) * 32);
      outIdx += 1;
    }
  }

  const rootByteOffset = layerOffsets[layerOffsets.length - 1] * 32;
  const rootHex = Buffer.from(
    nodes.buffer,
    nodes.byteOffset + rootByteOffset,
    32,
  ).toString("hex");

  return { rootHex, nodes, layerOffsets, layerLengths };
}

function getFlatLeafHashHex(
  tree: CachedSnapshotMerkleTree,
  leafIndex: number,
): string {
  const byteOff = leafIndex * 32;
  return Buffer.from(tree.nodes.buffer, tree.nodes.byteOffset + byteOff, 32).toString(
    "hex",
  );
}

function extractFlatRfc6962MerkleProof(
  tree: CachedSnapshotMerkleTree,
  leafIndex: number,
): string[] {
  if (!Number.isInteger(leafIndex) || leafIndex < 0 || leafIndex >= tree.leafCount) {
    throw new Error(`Invalid leafIndex ${leafIndex}`);
  }
  const proof: string[] = [];
  let idx = leafIndex;
  for (let level = 0; level < tree.layerLengths.length - 1; level++) {
    const len = tree.layerLengths[level];
    const base = tree.layerOffsets[level];
    const siblingIdx = idx % 2 === 0 ? idx + 1 : idx - 1;
    const actualSiblingIdx = siblingIdx >= 0 && siblingIdx < len ? siblingIdx : idx;
    const byteOff = (base + actualSiblingIdx) * 32;
    proof.push(
      Buffer.from(tree.nodes.buffer, tree.nodes.byteOffset + byteOff, 32).toString("hex"),
    );
    idx = Math.floor(idx / 2);
  }
  return proof;
}

function getCachedSnapshotTree(
  snapshotId: string,
  expectedRootHex: string,
): CachedSnapshotMerkleTree | null {
  const hit = snapshotTreeCache.get(snapshotId);
  if (!hit) return null;
  if (hit.expiresAt <= Date.now()) {
    snapshotTreeCache.delete(snapshotId);
    return null;
  }
  if (hit.reputationRoot.toLowerCase() !== expectedRootHex.toLowerCase()) {
    snapshotTreeCache.delete(snapshotId);
    return null;
  }
  // Refresh LRU recency
  snapshotTreeCache.delete(snapshotId);
  snapshotTreeCache.set(snapshotId, hit);
  return hit;
}

function setCachedSnapshotTree(entry: CachedSnapshotMerkleTree): void {
  const now = Date.now();
  for (const [key, val] of snapshotTreeCache) {
    if (val.expiresAt <= now) {
      snapshotTreeCache.delete(key);
    }
  }
  snapshotTreeCache.delete(entry.snapshotId);
  while (snapshotTreeCache.size >= SNAPSHOT_PROOF_CACHE_MAX_ENTRIES) {
    const oldestKey = snapshotTreeCache.keys().next().value;
    if (oldestKey === undefined) break;
    snapshotTreeCache.delete(oldestKey);
  }
  snapshotTreeCache.set(entry.snapshotId, entry);
}

async function loadSnapshotMerkleTreeForProof(
  snapshotId: string,
  expectedRootHex: string,
  expectedLeafCount?: number,
): Promise<CachedSnapshotMerkleTree> {
  const cached = getCachedSnapshotTree(snapshotId, expectedRootHex);
  if (cached) return cached;

  const existingLoad = snapshotTreeInFlight.get(snapshotId);
  if (existingLoad) {
    const loaded = await existingLoad;
    if (loaded.reputationRoot.toLowerCase() === expectedRootHex.toLowerCase()) {
      return loaded;
    }
  }

  // H-8: Global concurrency semaphore prevents parallel unauthenticated requests across
  // distinct historical epochs from triggering simultaneous full-table scans & OOM spikes.
  if (activeSnapshotTreeBuilds >= SNAPSHOT_PROOF_MAX_CONCURRENT_BUILDS) {
    throw new SnapshotProofBusyError();
  }
  activeSnapshotTreeBuilds += 1;

  const loadPromise = (async (): Promise<CachedSnapshotMerkleTree> => {
    try {
      let leafCount = 0;
      let lastLeafIndex = -1;
      const preallocated =
        expectedLeafCount !== undefined && expectedLeafCount > 0
          ? new Uint8Array(expectedLeafCount * 32)
          : null;
      const dynamicChunks: Uint8Array[] = [];

      while (true) {
        const page = await prisma.reputationSnapshotEntry.findMany({
          where: {
            snapshotId,
            ...(lastLeafIndex >= 0 ? { leafIndex: { gt: lastLeafIndex } } : {}),
          },
          orderBy: { leafIndex: "asc" },
          take: SNAPSHOT_LEAF_FETCH_PAGE_SIZE,
          select: {
            leafIndex: true,
            leafHash: true,
          },
        });

        if (!Array.isArray(page) || page.length === 0) {
          break;
        }

        const pageBuf = preallocated ? null : new Uint8Array(page.length * 32);
        for (let i = 0; i < page.length; i++) {
          const row = page[i];
          if (row.leafIndex !== leafCount) {
            throw new Error(
              `Snapshot ${snapshotId} has non-contiguous leafIndex: expected ${leafCount}, got ${row.leafIndex}`,
            );
          }
          if (typeof row.leafHash !== "string" || !HEX32_RE.test(row.leafHash)) {
            throw new Error(
              `Snapshot ${snapshotId} has invalid leafHash at index ${row.leafIndex}`,
            );
          }
          const leafBytes = Buffer.from(row.leafHash, "hex");
          if (preallocated) {
            if ((leafCount + 1) * 32 > preallocated.byteLength) {
              throw new Error(
                `Snapshot ${snapshotId} leaf count exceeded expected ${expectedLeafCount}`,
              );
            }
            preallocated.set(leafBytes, leafCount * 32);
          } else {
            pageBuf!.set(leafBytes, i * 32);
          }
          leafCount += 1;
        }
        if (pageBuf) {
          dynamicChunks.push(pageBuf);
        }

        const nextLast = page[page.length - 1]?.leafIndex ?? lastLeafIndex;
        if (page.length < SNAPSHOT_LEAF_FETCH_PAGE_SIZE || nextLast <= lastLeafIndex) {
          break;
        }
        lastLeafIndex = nextLast;
      }

      if (leafCount === 0) {
        throw new Error(
          `Snapshot ${snapshotId} contains no entries for Merkle proof reconstruction`,
        );
      }
      if (
        expectedLeafCount !== undefined &&
        expectedLeafCount > 0 &&
        leafCount !== expectedLeafCount
      ) {
        throw new Error(
          `Snapshot ${snapshotId} leaf count mismatch: expected ${expectedLeafCount}, loaded ${leafCount}`,
        );
      }

      let leafBytesFlat: Uint8Array;
      if (preallocated) {
        leafBytesFlat = preallocated;
      } else {
        leafBytesFlat = new Uint8Array(leafCount * 32);
        let offset = 0;
        for (const chunk of dynamicChunks) {
          leafBytesFlat.set(chunk, offset);
          offset += chunk.byteLength;
        }
        dynamicChunks.length = 0;
      }

      const flatTree = buildFlatRfc6962MerkleTree(leafBytesFlat, leafCount);
      if (flatTree.rootHex.toLowerCase() !== expectedRootHex.toLowerCase()) {
        throw new Error(
          `Snapshot ${snapshotId} reconstructed Merkle root (${flatTree.rootHex}) does not match anchored root (${expectedRootHex})`,
        );
      }

      const entry: CachedSnapshotMerkleTree = {
        snapshotId,
        reputationRoot: flatTree.rootHex.toLowerCase(),
        leafCount,
        nodes: flatTree.nodes,
        layerOffsets: flatTree.layerOffsets,
        layerLengths: flatTree.layerLengths,
        expiresAt: Date.now() + SNAPSHOT_PROOF_CACHE_TTL_MS,
      };
      setCachedSnapshotTree(entry);
      return entry;
    } finally {
      activeSnapshotTreeBuilds = Math.max(0, activeSnapshotTreeBuilds - 1);
    }
  })();

  snapshotTreeInFlight.set(snapshotId, loadPromise);
  try {
    return await loadPromise;
  } finally {
    if (snapshotTreeInFlight.get(snapshotId) === loadPromise) {
      snapshotTreeInFlight.delete(snapshotId);
    }
  }
}

/**
 * Resolves a wallet entry's RFC-6962 Merkle inclusion proof:
 * - Returns persisted `storedProof` directly when non-empty and valid (backwards-compatible with older snapshots).
 * - Computes the proof on-demand from cached compact flat Uint8Array layers when `storedProof` is empty/missing
 *   and verifies it against `expectedRoot` before returning.
 */
export async function resolveSnapshotEntryMerkleProof(params: {
  snapshotId: string;
  leafIndex: number;
  leafHash: string;
  storedProof: unknown;
  expectedRoot: string;
  leafCount: number;
}): Promise<string[]> {
  const normalizedLeafHash = params.leafHash.trim().toLowerCase();
  const normalizedRoot = params.expectedRoot.trim().toLowerCase();
  const requiredDepth = expectedMerkleDepth(params.leafCount);

  if (requiredDepth === 0) {
    if (params.leafIndex !== 0 || normalizedLeafHash !== normalizedRoot) {
      throw new Error(
        `Single-leaf snapshot ${params.snapshotId} leaf hash does not match anchored root`,
      );
    }
    return [];
  }

  const stored = Array.isArray(params.storedProof)
    ? params.storedProof.filter(
        (x): x is string => typeof x === "string" && HEX32_RE.test(x),
      )
    : [];

  if (
    stored.length === requiredDepth &&
    verifyRfc6962MerkleProof(
      normalizedLeafHash,
      params.leafIndex,
      stored,
      normalizedRoot,
    )
  ) {
    return stored;
  }

  const tree = await loadSnapshotMerkleTreeForProof(
    params.snapshotId,
    normalizedRoot,
    params.leafCount,
  );
  if (params.leafIndex < 0 || params.leafIndex >= tree.leafCount) {
    throw new Error(
      `leafIndex ${params.leafIndex} out of bounds for snapshot ${params.snapshotId} (${tree.leafCount} leaves)`,
    );
  }
  if (getFlatLeafHashHex(tree, params.leafIndex) !== normalizedLeafHash) {
    throw new Error(
      `Snapshot ${params.snapshotId} leafHash mismatch at leafIndex ${params.leafIndex}`,
    );
  }

  const proof = extractFlatRfc6962MerkleProof(tree, params.leafIndex);
  if (
    !verifyRfc6962MerkleProof(
      normalizedLeafHash,
      params.leafIndex,
      proof,
      normalizedRoot,
    )
  ) {
    throw new Error(
      `Computed on-demand Merkle proof failed verification for snapshot ${params.snapshotId} leafIndex ${params.leafIndex}`,
    );
  }
  return proof;
}

type SnapshotSourceUser = {
  id: string;
  username: string | null;
  walletAddress: string | null;
  ethWalletAddress: string | null;
  karma: number;
  protocolReputationScore: number;
  reputationMicroUsdc: bigint;
  humanityVerified: boolean;
  humanityExpiresAt: Date | null;
  gitcoinVerified: boolean;
  gitcoinExpiresAt: Date | null;
  worldIdNullifier: string | null;
  og69Verified: boolean;
};

/**
 * Loads all Comment Protocol users with a Solana wallet via deterministic keyset pagination
 * (`orderBy: { id: "asc" }`, `where: { id: { gt: cursorId } }`, `take: SNAPSHOT_USER_PAGE_SIZE`)
 * so concurrent user deletion/merges never cause silent cursor truncation (H-7) and
 * 50k–500k+ user tables never OOM or time out a single unbounded `findMany`.
 */
async function loadCommentProtocolUsersPaginated(): Promise<SnapshotSourceUser[]> {
  const users: SnapshotSourceUser[] = [];
  let cursorId: string | undefined;

  while (true) {
    const page = await prisma.user.findMany({
      where: {
        walletAddress: { not: null },
        ...(cursorId ? { id: { gt: cursorId } } : {}),
      },
      orderBy: { id: "asc" },
      take: SNAPSHOT_USER_PAGE_SIZE,
      select: {
        id: true,
        username: true,
        walletAddress: true,
        ethWalletAddress: true,
        karma: true,
        protocolReputationScore: true,
        reputationMicroUsdc: true,
        humanityVerified: true,
        humanityExpiresAt: true,
        gitcoinVerified: true,
        gitcoinExpiresAt: true,
        worldIdNullifier: true,
        og69Verified: true,
      },
    });

    if (!Array.isArray(page) || page.length === 0) {
      break;
    }

    users.push(...page);

    if (page.length < SNAPSHOT_USER_PAGE_SIZE) {
      break;
    }

    const lastId = page[page.length - 1]?.id;
    if (!lastId || lastId === cursorId) {
      break;
    }
    cursorId = lastId;
  }

  return users;
}

type PersistingTimestampRow = {
  createdAt?: Date;
  updatedAt?: Date;
};

function isPersistingRowStale(row: PersistingTimestampRow, nowMs = Date.now()): boolean {
  const ts = (row.updatedAt instanceof Date ? row.updatedAt : row.createdAt)?.getTime();
  if (typeof ts !== "number" || !Number.isFinite(ts)) {
    return true;
  }
  return nowMs - ts >= SNAPSHOT_PERSISTING_STALE_MS;
}

async function acquireSnapshotLease(epochDate: string): Promise<{
  acquired: boolean;
  redisAvailable: boolean;
  release: () => Promise<void>;
}> {
  let redis: ReturnType<typeof getRedis> = null;
  try {
    redis = getRedis();
  } catch {
    redis = null;
  }
  if (!redis) {
    return { acquired: false, redisAvailable: false, release: async () => {} };
  }

  const leaseKey = `${SNAPSHOT_LEASE_KEY_PREFIX}${epochDate}`;
  const token = crypto.randomUUID();
  try {
    const res = await redis.set(
      leaseKey,
      token,
      "EX",
      SNAPSHOT_LEASE_TTL_SECONDS,
      "NX",
    );
    if (res !== "OK") {
      return { acquired: false, redisAvailable: true, release: async () => {} };
    }
    return {
      acquired: true,
      redisAvailable: true,
      release: async () => {
        try {
          await redis!.eval(RELEASE_LEASE_LUA, 1, leaseKey, token);
        } catch {
          // Best-effort lease release; TTL expires automatically
        }
      },
    };
  } catch {
    return { acquired: false, redisAvailable: false, release: async () => {} };
  }
}

async function readStreamTextBounded(
  res: Response,
  maxBytes: number,
): Promise<string | null> {
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => {});
    return null;
  }
  if (!res.body) {
    const text = await res.text();
    return Buffer.byteLength(text, "utf8") <= maxBytes ? text : null;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          return null;
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8").decode(combined);
}

interface VerifiedManifestEntry {
  leafIndex: number;
  walletAddress: string;
  ethWalletAddress: string | null;
  userId: string | null;
  username: string | null;
  karma: bigint;
  protocolReputationScore: number;
  reputationMicroUsdc: bigint;
  commentCount: number;
  upvotesReceived: number;
  downvotesReceived: number;
  streakDays: number;
  flags: number;
  humanityVerified: boolean;
  gitcoinVerified: boolean;
  og69Verified: boolean;
  pohEligible: boolean;
  leafHex: string;
  leafHash: string;
}

async function fetchRawPinnedManifestJson(params: {
  manifestCid: string | null;
  arweaveTxId: string | null;
}): Promise<unknown | null> {
  const cid = params.manifestCid?.trim() || null;
  if (cid) {
    // 1. Check local ProtocolIpfsBlob first (fast hit for dev/test/synthetic manifests)
    try {
      if (typeof prisma.protocolIpfsBlob?.findUnique === "function") {
        const blob = await prisma.protocolIpfsBlob.findUnique({ where: { cid } });
        if (blob?.json) {
          return JSON.parse(blob.json) as unknown;
        }
      }
    } catch {
      // Fall through to external gateways
    }

    // 2. Fetch from allowlisted IPFS gateways when CID is public
    if (!isSyntheticCid(cid) && VALID_IPFS_CID_RE.test(cid)) {
      for (const buildUrl of SNAPSHOT_IPFS_GATEWAYS) {
        try {
          const res = await fetchWithSafeGatewayRedirects(buildUrl(cid), {
            allowedHostSuffixes: ALLOWED_SNAPSHOT_IPFS_GATEWAY_HOSTS,
            headers: { Accept: "application/json" },
            maxHops: 2,
            timeoutMs: 60_000,
          });
          if (!res || !res.ok) {
            await res?.body?.cancel().catch(() => {});
            continue;
          }
          const text = await readStreamTextBounded(
            res,
            MAX_SNAPSHOT_MANIFEST_FETCH_BYTES,
          );
          if (!text || !text.trim()) continue;
          return JSON.parse(text) as unknown;
        } catch {
          continue;
        }
      }
    }
  }

  // 3. Fallback to Arweave permanent gateway
  const arTx = params.arweaveTxId?.trim() || null;
  if (arTx) {
    try {
      const arRes = await fetchJsonFromArweaveDetailed<unknown>(
        arTx,
        MAX_SNAPSHOT_MANIFEST_FETCH_BYTES,
      );
      if (arRes.status === "ok") {
        return arRes.data;
      }
    } catch {
      // Fall through
    }
  }

  return null;
}

function verifyPinnedSnapshotManifest(
  raw: unknown,
  expected: {
    epochDate: string;
    epochYyyymmdd: number;
    reputationRoot: string;
    leafCount: number;
  },
): {
  entries: VerifiedManifestEntry[];
  flatTree: ReturnType<typeof buildFlatRfc6962MerkleTree>;
} | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (
    obj.epochDate !== expected.epochDate ||
    obj.epochYyyymmdd !== expected.epochYyyymmdd ||
    typeof obj.reputationRoot !== "string" ||
    obj.reputationRoot.toLowerCase() !== expected.reputationRoot.toLowerCase()
  ) {
    return null;
  }
  if (!Array.isArray(obj.entries) || obj.entries.length !== expected.leafCount) {
    return null;
  }
  if (expected.leafCount <= 0) return null;

  const entries: VerifiedManifestEntry[] = [];
  const leafBytesFlat = new Uint8Array(expected.leafCount * 32);

  for (let i = 0; i < obj.entries.length; i++) {
    const item = obj.entries[i] as Record<string, unknown> | null;
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    if (item.leafIndex !== i) return null;
    const decodedWallet = tryDecodeValidSolanaWallet(item.walletAddress);
    if (!decodedWallet) return null;
    if (typeof item.leafHex !== "string" || !HEX77_RE.test(item.leafHex)) return null;
    if (typeof item.leafHash !== "string" || !HEX32_RE.test(item.leafHash)) return null;

    const leafBytes = hexToBytes(item.leafHex, 77);
    const computedLeafHashBuf = rfc6962LeafHash(leafBytes);
    const computedLeafHashHex = computedLeafHashBuf.toString("hex");
    if (computedLeafHashHex !== item.leafHash.toLowerCase()) {
      return null;
    }
    leafBytesFlat.set(computedLeafHashBuf, i * 32);

    const commentCount = parseNonNegativeIntField(item.commentCount);
    const humanityVerified = item.humanityVerified === true;
    const gitcoinVerified = item.gitcoinVerified === true;
    const og69Verified = item.og69Verified === true;
    const pohEligible =
      typeof item.pohEligible === "boolean"
        ? item.pohEligible
        : isReputationLeafPohEligible({
            commentCount,
            humanityVerified,
            gitcoinVerified,
          });
    const flags =
      typeof item.flags === "number" && Number.isInteger(item.flags)
        ? item.flags
        : computeSnapshotFlags({
            commentCount,
            humanityVerified,
            gitcoinVerified,
            og69Verified,
          });

    entries.push({
      leafIndex: i,
      walletAddress: decodedWallet.wallet,
      ethWalletAddress:
        typeof item.ethWalletAddress === "string" && item.ethWalletAddress.trim()
          ? item.ethWalletAddress.trim()
          : null,
      userId:
        typeof item.userId === "string" && item.userId.trim()
          ? item.userId.trim()
          : null,
      username:
        typeof item.username === "string" && item.username.trim()
          ? item.username.trim()
          : null,
      karma: clampI64(parseBigIntField(item.karma)),
      protocolReputationScore:
        typeof item.protocolReputationScore === "number" &&
        Number.isFinite(item.protocolReputationScore)
          ? Math.trunc(item.protocolReputationScore)
          : 0,
      reputationMicroUsdc: clampU64(parseBigIntField(item.reputationMicroUsdc)),
      commentCount,
      upvotesReceived: parseNonNegativeIntField(item.upvotesReceived),
      downvotesReceived: parseNonNegativeIntField(item.downvotesReceived),
      streakDays: parseNonNegativeIntField(item.streakDays),
      flags,
      humanityVerified,
      gitcoinVerified,
      og69Verified,
      pohEligible,
      leafHex: item.leafHex.toLowerCase(),
      leafHash: computedLeafHashHex,
    });
  }

  const flatTree = buildFlatRfc6962MerkleTree(leafBytesFlat, entries.length);
  if (flatTree.rootHex.toLowerCase() !== expected.reputationRoot.toLowerCase()) {
    return null;
  }
  return { entries, flatTree };
}

async function verifyPersistedEntryCount(
  snapshotId: string,
  expectedLeafCount: number,
): Promise<void> {
  if (typeof prisma.reputationSnapshotEntry?.count !== "function") {
    return;
  }
  const actualCount = await prisma.reputationSnapshotEntry.count({
    where: { snapshotId },
  });
  if (actualCount !== expectedLeafCount) {
    throw new Error(
      `Snapshot ${snapshotId} persisted entry count mismatch: expected ${expectedLeafCount}, found ${actualCount}`,
    );
  }
}

async function touchPersistingSnapshotHeartbeat(snapshotId: string): Promise<void> {
  if (!snapshotId) return;
  try {
    if (typeof prisma.reputationSnapshot?.updateMany === "function") {
      await prisma.reputationSnapshot.updateMany({
        where: { id: snapshotId, status: "persisting" },
        data: { updatedAt: new Date() },
      });
    }
  } catch {
    // Best-effort heartbeat; never abort chunk persistence on transient timestamp touch failure
  }
}

async function persistSnapshotEntryChunkWithRetry(
  chunk: Array<{
    snapshotId: string;
    leafIndex: number;
    walletAddress: string;
    ethWalletAddress: string | null;
    userId: string | null;
    username: string | null;
    karma: bigint;
    protocolReputationScore: number;
    reputationMicroUsdc: bigint;
    commentCount: number;
    upvotesReceived: number;
    downvotesReceived: number;
    streakDays: number;
    flags: number;
    humanityVerified: boolean;
    gitcoinVerified: boolean;
    og69Verified: boolean;
    pohEligible: boolean;
    leafHex: string;
    leafHash: string;
    merkleProof: string[];
  }>,
  maxAttempts = 3,
): Promise<void> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await prisma.$transaction(async (tx) => {
        await tx.reputationSnapshotEntry.createMany({
          data: chunk,
          skipDuplicates: true,
        });
      });
      if (chunk.length > 0) {
        await touchPersistingSnapshotHeartbeat(chunk[0].snapshotId);
      }
      return;
    } catch (err) {
      lastErr = err;
      if (attempt >= maxAttempts) break;
      await new Promise((resolve) => setTimeout(resolve, 250 * attempt));
    }
  }
  throw lastErr;
}

/**
 * Builds, encodes (77-byte `REPUTATION_LEAF_V1`), Merkle-hashes (RFC-6962), pins to
 * IPFS + Arweave, persists entries, anchors via Solana SPL Memo v2 (+ optional
 * `comment-protocol` PDA), and finalizes the daily cross-ecosystem Reputation Snapshot.
 */
export async function createAndAnchorReputationSnapshot(
  epochDate = getUtcEpochDate(),
  opts?: { force?: boolean },
): Promise<ReputationSnapshotSummary> {
  const epochYyyymmdd = epochDateToYyyymmdd(epochDate);
  const force = opts?.force === true;

  const existingBeforeBuild = await prisma.reputationSnapshot.findUnique({
    where: { epochDate },
  });
  const needsAnchorRetry = Boolean(
    !force &&
      existingBeforeBuild &&
      existingBeforeBuild.status === "indexed" &&
      !existingBeforeBuild.solanaTxSig &&
      !existingBeforeBuild.onChainSnapshotPda &&
      typeof prisma.reputationSnapshot?.update === "function",
  );
  if (
    !force &&
    existingBeforeBuild &&
    existingBeforeBuild.status !== "persisting" &&
    !needsAnchorRetry
  ) {
    return serializeSnapshotSummary(existingBeforeBuild, { alreadyExisted: true });
  }

  // M-V4-24: Refuse force-overwrite BEFORE pinning IPFS/Arweave or anchoring Solana Memo
  // whenever an immutable on-chain anchor (`solanaTxSig` or `onChainSnapshotPda`) exists OR
  // any `PrizePoolDistribution` references this snapshot.
  if (force && existingBeforeBuild) {
    if (existingBeforeBuild.solanaTxSig || existingBeforeBuild.onChainSnapshotPda) {
      throw new SnapshotRootConflictError(
        `Cannot force-overwrite anchored ReputationSnapshot for ${epochDate}: already bound on-chain (${existingBeforeBuild.onChainSnapshotPda ?? existingBeforeBuild.solanaTxSig})`,
      );
    }
    const referencedDists =
      typeof prisma.prizePoolDistribution?.count === "function"
        ? await prisma.prizePoolDistribution.count({
            where: { reputationSnapshotId: existingBeforeBuild.id },
          })
        : 0;
    if (referencedDists > 0) {
      throw new SnapshotRootConflictError(
        `Cannot force-overwrite ReputationSnapshot for ${epochDate}: referenced by ${referencedDists} PrizePoolDistribution record(s)`,
      );
    }
  }

  // H-6: Acquire distributed Redis lease (SET NX EX 900) before mutating or creating a
  // `"persisting"` snapshot so overlapping cron / distribute-pools runs never race.
  const lease = await acquireSnapshotLease(epochDate);
  if (lease.redisAvailable && !lease.acquired) {
    throw new SnapshotInProgressError(epochDate);
  }

  try {
    // H-6: Enforce DB 15m staleness guard when Redis lease is unavailable so an active
    // worker's `"persisting"` row is never modified or CASCADE-deleted mid-chunk.
    if (
      existingBeforeBuild &&
      existingBeforeBuild.status === "persisting" &&
      !lease.acquired &&
      !isPersistingRowStale(existingBeforeBuild as PersistingTimestampRow)
    ) {
      throw new SnapshotInProgressError(epochDate);
    }

    const canTrackPersistingStatus =
      typeof prisma.reputationSnapshot?.update === "function";

    // Anchor-only retry for previously `"indexed"` snapshots whose Solana Memo / PDA anchor
    // did not land on the initial run (never rebuilds or mutates the committed Merkle root).
    if (needsAnchorRetry && existingBeforeBuild) {
      let retrySolanaTxSig = existingBeforeBuild.solanaTxSig;
      let retrySolanaSlot = existingBeforeBuild.solanaSlot;
      let retryOnChainPda = existingBeforeBuild.onChainSnapshotPda;

      await precheckOnChainSnapshotPdaConflict({
        epochYyyymmdd: existingBeforeBuild.epochYyyymmdd,
        reputationRootHex: existingBeforeBuild.reputationRoot,
        force: false,
      });

      const memoPayload = buildCompactReputationMemoPayload({
        epochDate: existingBeforeBuild.epochDate,
        reputationRoot: existingBeforeBuild.reputationRoot,
        leafCount: existingBeforeBuild.leafCount,
        manifestCid: existingBeforeBuild.manifestCid,
        arweaveTxId: existingBeforeBuild.arweaveTxId,
      });
      try {
        const anchored = await anchorSolanaMemo(memoPayload);
        if (anchored) {
          retrySolanaTxSig = anchored.sig;
          retrySolanaSlot = BigInt(anchored.slot);
        }
      } catch (err) {
        console.error(
          "[reputation-snapshot] Solana SPL Memo v2 anchor retry failed:",
          redactRpcError(err),
        );
      }

      if (existingBeforeBuild.manifestCidHash) {
        const pdaRes = await maybeRecordOnChainCommentProtocolSnapshotPda({
          epochYyyymmdd: existingBeforeBuild.epochYyyymmdd,
          reputationRootHex: existingBeforeBuild.reputationRoot,
          manifestCidHashHex: existingBeforeBuild.manifestCidHash,
          leafCount: existingBeforeBuild.leafCount,
          force: false,
        });
        if (pdaRes) {
          retryOnChainPda = pdaRes.pda;
          if (!retrySolanaTxSig && pdaRes.txSig) {
            retrySolanaTxSig = pdaRes.txSig;
          }
        }
      }

      if (retrySolanaTxSig || retryOnChainPda) {
        const promoted = await prisma.reputationSnapshot.update({
          where: { id: existingBeforeBuild.id },
          data: {
            status: "anchored",
            solanaTxSig: retrySolanaTxSig,
            solanaSlot: retrySolanaSlot,
            onChainSnapshotPda: retryOnChainPda,
          },
        });
        return serializeSnapshotSummary(promoted, { alreadyExisted: true });
      }
      return serializeSnapshotSummary(existingBeforeBuild, { alreadyExisted: true });
    }

    // C-3: When resuming an interrupted `"persisting"` snapshot that already has a pinned
    // manifest (`manifestCid` or `arweaveTxId`), fetch & cryptographically verify the pinned
    // manifest against `existingBeforeBuild.reputationRoot` to finish inserting missing chunks
    // (never rebuilding from mutated live tables and deadlocking with SnapshotRootConflictError).
    if (
      !force &&
      existingBeforeBuild &&
      existingBeforeBuild.status === "persisting" &&
      (existingBeforeBuild.manifestCid || existingBeforeBuild.arweaveTxId)
    ) {
      // M-12: Refresh `updatedAt` immediately on resume so concurrent workers see active progress.
      await touchPersistingSnapshotHeartbeat(existingBeforeBuild.id);
      const rawManifest = await fetchRawPinnedManifestJson({
        manifestCid: existingBeforeBuild.manifestCid,
        arweaveTxId: existingBeforeBuild.arweaveTxId,
      });
      const verified = rawManifest
        ? verifyPinnedSnapshotManifest(rawManifest, {
            epochDate: existingBeforeBuild.epochDate,
            epochYyyymmdd: existingBeforeBuild.epochYyyymmdd,
            reputationRoot: existingBeforeBuild.reputationRoot,
            leafCount: existingBeforeBuild.leafCount,
          })
        : null;

      if (verified) {
        invalidateSnapshotProofCache(existingBeforeBuild.id);
        for (
          let i = 0;
          i < verified.entries.length;
          i += SNAPSHOT_ENTRY_CHUNK_SIZE
        ) {
          const slice = verified.entries.slice(i, i + SNAPSHOT_ENTRY_CHUNK_SIZE);
          await persistSnapshotEntryChunkWithRetry(
            slice.map((e) => ({
              snapshotId: existingBeforeBuild.id,
              leafIndex: e.leafIndex,
              walletAddress: e.walletAddress,
              ethWalletAddress: e.ethWalletAddress,
              userId: e.userId,
              username: e.username,
              karma: e.karma,
              protocolReputationScore: e.protocolReputationScore,
              reputationMicroUsdc: e.reputationMicroUsdc,
              commentCount: e.commentCount,
              upvotesReceived: e.upvotesReceived,
              downvotesReceived: e.downvotesReceived,
              streakDays: e.streakDays,
              flags: e.flags,
              humanityVerified: e.humanityVerified,
              gitcoinVerified: e.gitcoinVerified,
              og69Verified: e.og69Verified,
              pohEligible: e.pohEligible,
              leafHex: e.leafHex,
              leafHash: e.leafHash,
              merkleProof: [] as string[],
            })),
          );
        }

        await verifyPersistedEntryCount(
          existingBeforeBuild.id,
          existingBeforeBuild.leafCount,
        );

        let resumedSolanaTxSig = existingBeforeBuild.solanaTxSig;
        let resumedSolanaSlot = existingBeforeBuild.solanaSlot;
        let resumedOnChainPda = existingBeforeBuild.onChainSnapshotPda;

        if (!resumedSolanaTxSig && !resumedOnChainPda) {
          await precheckOnChainSnapshotPdaConflict({
            epochYyyymmdd: existingBeforeBuild.epochYyyymmdd,
            reputationRootHex: existingBeforeBuild.reputationRoot,
            force: false,
          });
          const memoPayload = buildCompactReputationMemoPayload({
            epochDate: existingBeforeBuild.epochDate,
            reputationRoot: existingBeforeBuild.reputationRoot,
            leafCount: existingBeforeBuild.leafCount,
            manifestCid: existingBeforeBuild.manifestCid,
            arweaveTxId: existingBeforeBuild.arweaveTxId,
          });
          try {
            const anchored = await anchorSolanaMemo(memoPayload);
            if (anchored) {
              resumedSolanaTxSig = anchored.sig;
              resumedSolanaSlot = BigInt(anchored.slot);
            }
          } catch (err) {
            console.error(
              "[reputation-snapshot] Solana SPL Memo v2 anchor failed during resume:",
              redactRpcError(err),
            );
          }
          if (existingBeforeBuild.manifestCidHash) {
            const pdaRes = await maybeRecordOnChainCommentProtocolSnapshotPda({
              epochYyyymmdd: existingBeforeBuild.epochYyyymmdd,
              reputationRootHex: existingBeforeBuild.reputationRoot,
              manifestCidHashHex: existingBeforeBuild.manifestCidHash,
              leafCount: existingBeforeBuild.leafCount,
              force: false,
            });
            if (pdaRes) {
              resumedOnChainPda = pdaRes.pda;
              if (!resumedSolanaTxSig && pdaRes.txSig) {
                resumedSolanaTxSig = pdaRes.txSig;
              }
            }
          }
        }

        const resumedFinalStatus =
          resumedSolanaTxSig || resumedOnChainPda ? "anchored" : "indexed";
        const finalSnapshot = canTrackPersistingStatus
          ? await prisma.reputationSnapshot.update({
              where: { id: existingBeforeBuild.id },
              data: {
                status: resumedFinalStatus,
                solanaTxSig: resumedSolanaTxSig,
                solanaSlot: resumedSolanaSlot,
                onChainSnapshotPda: resumedOnChainPda,
              },
            })
          : {
              ...existingBeforeBuild,
              status: resumedFinalStatus,
              solanaTxSig: resumedSolanaTxSig,
              solanaSlot: resumedSolanaSlot,
              onChainSnapshotPda: resumedOnChainPda,
            };

        setCachedSnapshotTree({
          snapshotId: finalSnapshot.id,
          reputationRoot: existingBeforeBuild.reputationRoot.toLowerCase(),
          leafCount: existingBeforeBuild.leafCount,
          nodes: verified.flatTree.nodes,
          layerOffsets: verified.flatTree.layerOffsets,
          layerLengths: verified.flatTree.layerLengths,
          expiresAt: Date.now() + SNAPSHOT_PROOF_CACHE_TTL_MS,
        });

        return serializeSnapshotSummary(finalSnapshot, { alreadyExisted: false });
      }

      // If already anchored on-chain but the manifest gateway is transiently unreachable,
      // fail with a retryable error rather than throwing non-retryable SnapshotRootConflictError.
      if (existingBeforeBuild.solanaTxSig || existingBeforeBuild.onChainSnapshotPda) {
        throw new Error(
          `Unable to fetch and verify pinned manifest for anchored persisting ReputationSnapshot ${epochDate} (root=${existingBeforeBuild.reputationRoot}); retry when IPFS/Arweave gateway recovers`,
        );
      }
    }

    // 1. Load all Comment Protocol users via keyset pagination + TopNews feed in parallel
    const [cpUsersRaw, topNewsByWallet] = await Promise.all([
      loadCommentProtocolUsersPaginated(),
      fetchTopNewsSnapshotFeed(),
    ]);

    const cpUsers = cpUsersRaw.filter(
      (u): u is typeof u & { walletAddress: string } =>
        tryDecodeValidSolanaWallet(u.walletAddress) !== null,
    );
    cpUsersRaw.length = 0;

    // 2. Chunked sequential Comment Protocol activity & streak queries (<= 2,000 users per chunk)
    // so 50k+ users never exceed Postgres bind parameter limits or exhaust DB connections.
    const webCommentByUser = new Map<string, { count: number; scoreSum: number }>();
    const memeByUser = new Map<string, { count: number; scoreSum: number }>();
    const protoByUser = new Map<
      string,
      { count: number; upvotes: number; downvotes: number }
    >();
    const protoUnlinkedByWallet = new Map<
      string,
      { count: number; upvotes: number; downvotes: number }
    >();
    const streakMap = new Map<string, { currentStreak: number }>();

    if (cpUsers.length > 0) {
      const userChunks = chunkArray(cpUsers, SNAPSHOT_AUX_CHUNK_SIZE);

      for (const chunk of userChunks) {
        const ids = chunk.map((u) => u.id);

        const [webGroup, memeGroup, protoGroup, computedStreaks] =
          await Promise.all([
            prisma.comment.groupBy({
              by: ["userId"],
              where: { userId: { in: ids } },
              _count: { _all: true },
              _sum: { score: true },
            }),
            prisma.meme.groupBy({
              by: ["userId"],
              where: { userId: { in: ids } },
              _count: { _all: true },
              _sum: { score: true },
            }),
            // M-14: Align PoH comment counting with `human-verification.ts` (count ALL protocol
            // comments including hidden ones, and exclude memes from commentCount).
            prisma.protocolComment.groupBy({
              by: ["userId"],
              where: { userId: { in: ids } },
              _count: { _all: true },
              _sum: { upvotes: true, downvotes: true },
            }),
            computeUserStreaksBatch(
              chunk.map((u) => ({
                id: u.id,
                walletAddress: u.walletAddress,
                ethWalletAddress: u.ethWalletAddress,
              })),
              { bypassCache: true },
            ),
          ]);

        for (const [uid, summary] of computedStreaks) {
          streakMap.set(uid, summary);
        }
        for (const row of webGroup) {
          webCommentByUser.set(row.userId, {
            count: row._count._all,
            scoreSum: row._sum.score ?? 0,
          });
        }
        for (const row of memeGroup) {
          memeByUser.set(row.userId, {
            count: row._count._all,
            scoreSum: row._sum.score ?? 0,
          });
        }
        for (const row of protoGroup) {
          if (!row.userId) continue;
          protoByUser.set(row.userId, {
            count: row._count._all,
            upvotes: row._sum.upvotes ?? 0,
            downvotes: row._sum.downvotes ?? 0,
          });
        }
      }
    }

    // 3. Merge Comment Protocol + TopNews entries keyed strictly by unique Solana wallet
    type MergedWalletRecord = {
      walletAddress: string;
      walletBytes: Uint8Array;
      ethWalletAddress: string | null;
      userId: string | null;
      username: string | null;
      karma: bigint;
      protocolReputationScore: number;
      reputationMicroUsdc: bigint;
      commentCount: number;
      upvotesReceived: number;
      downvotesReceived: number;
      streakDays: number;
      humanityVerified: boolean;
      gitcoinVerified: boolean;
      og69Verified: boolean;
      pohEligible: boolean;
      flags: number;
      leafBytes: Uint8Array;
      leafHex: string;
    };

    const cpUserByWallet = new Map<string, (typeof cpUsers)[number]>();
    for (const u of cpUsers) {
      const w = u.walletAddress.trim();
      if (!cpUserByWallet.has(w)) {
        cpUserByWallet.set(w, u);
      }
    }

    const allWallets = new Set<string>([
      ...cpUserByWallet.keys(),
      ...topNewsByWallet.keys(),
    ]);

    // M-6: Query unlinked ProtocolComment rows in chunks over ALL wallets (including
    // TopNews-only wallets that have no Comment Protocol `User` row yet).
    if (allWallets.size > 0) {
      const allWalletChunks = chunkArray(
        Array.from(allWallets),
        SNAPSHOT_AUX_CHUNK_SIZE,
      );
      for (const walletChunk of allWalletChunks) {
        const unlinkedGroup = await prisma.protocolComment.groupBy({
          by: ["authorWallet"],
          where: {
            userId: null,
            authorWallet: { in: walletChunk },
          },
          _count: { _all: true },
          _sum: { upvotes: true, downvotes: true },
        });
        for (const row of unlinkedGroup) {
          protoUnlinkedByWallet.set(row.authorWallet, {
            count: row._count._all,
            upvotes: row._sum.upvotes ?? 0,
            downvotes: row._sum.downvotes ?? 0,
          });
        }
      }
    }

    const mergedRecords: MergedWalletRecord[] = [];
    for (const walletAddress of allWallets) {
      const decodedWallet = tryDecodeValidSolanaWallet(walletAddress);
      if (!decodedWallet) continue;

      const cpUser = cpUserByWallet.get(walletAddress) ?? null;
      const tnEntry = topNewsByWallet.get(walletAddress) ?? null;

      const webStats = cpUser ? webCommentByUser.get(cpUser.id) : undefined;
      const memeStats = cpUser ? memeByUser.get(cpUser.id) : undefined;
      const protoStats = cpUser ? protoByUser.get(cpUser.id) : undefined;
      const unlinkedStats = protoUnlinkedByWallet.get(walletAddress);

      const cpWebCount = webStats?.count ?? 0;
      const cpMemeCount = memeStats?.count ?? 0;
      const cpProtoCount = (protoStats?.count ?? 0) + (unlinkedStats?.count ?? 0);
      // M-14: Align with `human-verification.ts` (web + protocol comments; memes are not comments).
      const cpTotalComments = cpWebCount + cpProtoCount;

      const cpWebUpvotes = Math.max(0, (webStats?.scoreSum ?? 0) - cpWebCount);
      const cpMemeUpvotes = Math.max(0, (memeStats?.scoreSum ?? 0) - cpMemeCount);
      const cpProtoUpvotes =
        (protoStats?.upvotes ?? 0) + (unlinkedStats?.upvotes ?? 0);
      const cpProtoDownvotes =
        (protoStats?.downvotes ?? 0) + (unlinkedStats?.downvotes ?? 0);
      const cpUpvotes = cpWebUpvotes + cpMemeUpvotes + cpProtoUpvotes;
      const cpDownvotes = cpProtoDownvotes;

      const cpKarma = BigInt(cpUser?.karma ?? 0);
      const cpProtocolRep = BigInt(cpUser?.protocolReputationScore ?? 0);
      const tnKarma = tnEntry?.karma ?? BigInt(0);
      const karma = clampI64(cpKarma + cpProtocolRep + tnKarma);

      // H-7: Treat World ID (`worldIdNullifier`) as PoH-verified in both `pohEligible`
      // and on-chain v1 snapshot flags (`FLAG_HUMANITY_VERIFIED | FLAG_POH_ELIGIBLE`).
      const cpWorldId = hasActiveWorldIdVerification(cpUser);
      const cpHumanity = hasActiveHumanityVerification(cpUser) || cpWorldId;
      const cpGitcoin = hasActiveGitcoinVerification(cpUser);
      const cpOg69 = Boolean(cpUser?.og69Verified);

      const humanityVerified = cpHumanity || Boolean(tnEntry?.humanityVerified);
      const gitcoinVerified = cpGitcoin || Boolean(tnEntry?.gitcoinVerified);
      const og69Verified = cpOg69 || Boolean(tnEntry?.og69Verified);

      // Effective reputation micro-USDC: max(CP effective, TopNews effective) with active OG69 $100k boost
      const cpBaseMicro = cpUser?.reputationMicroUsdc ?? BigInt(0);
      const cpEffectiveMicro = clampU64(
        cpBaseMicro + (og69Verified ? OG69_REPUTATION_BOOST_MICRO_USDC : BigInt(0)),
      );
      const tnEffectiveMicro = clampU64(tnEntry?.reputationMicroUsdc ?? BigInt(0));
      const reputationMicroUsdc =
        cpEffectiveMicro >= tnEffectiveMicro ? cpEffectiveMicro : tnEffectiveMicro;

      const commentCount = clampU32(
        Math.max(cpTotalComments, tnEntry?.commentCount ?? 0),
      );
      const upvotesReceived = clampU32(cpUpvotes + (tnEntry?.upvotesReceived ?? 0));
      const downvotesReceived = clampU32(
        cpDownvotes + (tnEntry?.downvotesReceived ?? 0),
      );

      const cpStreak = cpUser ? (streakMap.get(cpUser.id)?.currentStreak ?? 0) : 0;
      const streakDays = clampU32(Math.max(cpStreak, tnEntry?.streakDays ?? 0));

      const pohEligible = isReputationLeafPohEligible({
        commentCount,
        humanityVerified,
        gitcoinVerified,
      });
      const flags = computeSnapshotFlags({
        commentCount,
        humanityVerified,
        gitcoinVerified,
        og69Verified,
      });

      const leafBytes = encodeReputationLeafV1({
        epochYyyymmdd,
        wallet: decodedWallet.bytes,
        karma,
        reputationMicroUsdc,
        commentCount,
        upvotesReceived,
        downvotesReceived,
        streakDays,
        flags,
      });

      mergedRecords.push({
        walletAddress: decodedWallet.wallet,
        walletBytes: decodedWallet.bytes,
        ethWalletAddress: cpUser?.ethWalletAddress ?? tnEntry?.ethWalletAddress ?? null,
        userId: cpUser?.id ?? null,
        username: cpUser?.username ?? tnEntry?.username ?? null,
        karma,
        protocolReputationScore: cpUser?.protocolReputationScore ?? 0,
        reputationMicroUsdc,
        commentCount,
        upvotesReceived,
        downvotesReceived,
        streakDays,
        humanityVerified,
        gitcoinVerified,
        og69Verified,
        pohEligible,
        flags,
        leafBytes,
        leafHex: bytesToHex(leafBytes),
      });
    }

    // H-9: Release intermediate user & stats collections early to minimize peak heap.
    cpUsers.length = 0;
    cpUserByWallet.clear();
    topNewsByWallet.clear();
    webCommentByUser.clear();
    memeByUser.clear();
    protoByUser.clear();
    protoUnlinkedByWallet.clear();
    streakMap.clear();
    allWallets.clear();

    // Handle empty ecosystem cleanly (cannot build an RFC-6962 Merkle tree with 0 leaves)
    if (mergedRecords.length === 0) {
      return {
        id: "",
        epochDate,
        epochYyyymmdd,
        reputationRoot: "0".repeat(64),
        leafCount: 0,
        totalKarma: "0",
        totalReputationMicroUsdc: "0",
        manifestCid: null,
        manifestCidHash: null,
        arweaveTxId: null,
        arweaveUrl: null,
        solanaTxSig: null,
        solscanUrl: null,
        solanaSlot: null,
        onChainSnapshotPda: null,
        status: "empty",
        createdAt: new Date().toISOString(),
        alreadyExisted: false,
      };
    }

    // 4. Sort strictly ascending by raw 32-byte wallet pubkey lexicographically
    mergedRecords.sort((a, b) => compareBytes32Lex(a.walletBytes, b.walletBytes));

    // 5. Build compact flat RFC-6962 Merkle tree (do NOT materialize per-user proof arrays
    //    in RAM or Postgres; proofs are computed on-demand from flat Uint8Array layers).
    const leafCount = mergedRecords.length;
    const leafBytesFlat = new Uint8Array(leafCount * 32);
    let totalKarma = BigInt(0);
    let totalReputationMicroUsdc = BigInt(0);

    const builtEntries = mergedRecords.map((rec, leafIndex) => {
      totalKarma = clampI64(totalKarma + rec.karma);
      totalReputationMicroUsdc = clampU64(
        totalReputationMicroUsdc + rec.reputationMicroUsdc,
      );
      const leafHashBuf = rfc6962LeafHash(rec.leafBytes);
      leafBytesFlat.set(leafHashBuf, leafIndex * 32);
      return {
        walletAddress: rec.walletAddress,
        ethWalletAddress: rec.ethWalletAddress,
        userId: rec.userId,
        username: rec.username,
        karma: rec.karma,
        protocolReputationScore: rec.protocolReputationScore,
        reputationMicroUsdc: rec.reputationMicroUsdc,
        commentCount: rec.commentCount,
        upvotesReceived: rec.upvotesReceived,
        downvotesReceived: rec.downvotesReceived,
        streakDays: rec.streakDays,
        humanityVerified: rec.humanityVerified,
        gitcoinVerified: rec.gitcoinVerified,
        og69Verified: rec.og69Verified,
        pohEligible: rec.pohEligible,
        flags: rec.flags,
        leafHex: rec.leafHex,
        leafIndex,
        leafHash: leafHashBuf.toString("hex"),
      };
    });
    // Release mergedRecords (and raw walletBytes / leafBytes buffers) before manifest serialization
    mergedRecords.length = 0;

    const flatTree = buildFlatRfc6962MerkleTree(leafBytesFlat, leafCount);
    const reputationRoot = flatTree.rootHex;

    // M-V4-24: Check on-chain PDA root conflicts BEFORE pinning IPFS/Arweave or anchoring Solana Memo!
    await precheckOnChainSnapshotPdaConflict({
      epochYyyymmdd,
      reputationRootHex: reputationRoot,
      force,
    });

    // 6. Dual-pin full JSON manifest to IPFS + Arweave (H-9: rawFileUpload + 90s timeout)
    let manifestObj: Record<string, unknown> | null = {
      version: 1,
      schema: "reputation_snapshot.v1",
      anchor: "solana-memo-v2",
      epochDate,
      epochYyyymmdd,
      reputationRoot,
      leafCount: builtEntries.length,
      totalKarma: totalKarma.toString(),
      totalReputationMicroUsdc: totalReputationMicroUsdc.toString(),
      entries: builtEntries.map((e) => ({
        leafIndex: e.leafIndex,
        walletAddress: e.walletAddress,
        ethWalletAddress: e.ethWalletAddress,
        userId: e.userId,
        username: e.username,
        karma: e.karma.toString(),
        protocolReputationScore: e.protocolReputationScore,
        reputationMicroUsdc: e.reputationMicroUsdc.toString(),
        commentCount: e.commentCount,
        upvotesReceived: e.upvotesReceived,
        downvotesReceived: e.downvotesReceived,
        streakDays: e.streakDays,
        flags: e.flags,
        humanityVerified: e.humanityVerified,
        gitcoinVerified: e.gitcoinVerified,
        og69Verified: e.og69Verified,
        pohEligible: e.pohEligible,
        leafHex: e.leafHex,
        leafHash: e.leafHash,
      })),
    };

    const pinJsonWithOpts = pinJsonObject as (
      name: string,
      object: unknown,
      opts?: { label?: string; timeoutMs?: number; rawFileUpload?: boolean },
    ) => Promise<{ cid: string; cidHash: string; uri: string }>;

    const [ipfsResult, arweaveResult] = await Promise.all([
      pinJsonWithOpts("reputation_snapshot.v1", manifestObj, {
        label: "reputation_snapshot.v1",
        timeoutMs: 90_000,
        rawFileUpload: true,
      }),
      uploadJsonToArweave("reputation_snapshot.v1", manifestObj, [
        { name: "Epoch-Date", value: epochDate },
        { name: "Epoch-Yyyymmdd", value: String(epochYyyymmdd) },
        { name: "Reputation-Root", value: reputationRoot },
        { name: "Leaf-Count", value: String(builtEntries.length) },
      ]),
    ]);
    manifestObj = null;

    const allowSynthetic =
      process.env.PROTOCOL_IPFS_SYNTHETIC_FALLBACK === "true" ||
      process.env.PROTOCOL_IPFS_SYNTHETIC_FALLBACK === "1";
    if (
      process.env.NODE_ENV === "production" &&
      !allowSynthetic &&
      isSyntheticCid(ipfsResult.cid)
    ) {
      throw new Error(
        "Refusing to anchor synthetic reputation snapshot manifest CID in production",
      );
    }

    const manifestCid: string | null = ipfsResult.cid;
    const manifestCidHash: string | null = ipfsResult.cidHash;
    const arweaveTxId: string | null = arweaveResult?.arweaveTxId ?? null;

    let solanaTxSig: string | null = null;
    let solanaSlot: bigint | null = null;
    let onChainSnapshotPda: string | null = null;

    const runOnChainAnchoring = async () => {
      const memoPayload = buildCompactReputationMemoPayload({
        epochDate,
        reputationRoot,
        leafCount: builtEntries.length,
        manifestCid,
        arweaveTxId,
      });

      try {
        const anchored = await anchorSolanaMemo(memoPayload);
        if (anchored) {
          solanaTxSig = anchored.sig;
          solanaSlot = BigInt(anchored.slot);
        }
      } catch (err) {
        console.error(
          "[reputation-snapshot] Solana SPL Memo v2 anchor failed:",
          redactRpcError(err),
        );
      }

      // Optional on-chain `comment-protocol` PDA write when REPUTATION_PDA_SYNC_ENABLED === "true"
      const pdaRes = manifestCidHash
        ? await maybeRecordOnChainCommentProtocolSnapshotPda({
            epochYyyymmdd,
            reputationRootHex: reputationRoot,
            manifestCidHashHex: manifestCidHash,
            leafCount: builtEntries.length,
            force,
          })
        : null;
      onChainSnapshotPda = pdaRes?.pda ?? null;
      if (!solanaTxSig && pdaRes?.txSig) {
        solanaTxSig = pdaRes.txSig;
      }
    };

    // C-3: When `prisma.reputationSnapshot.update` is available (normal production DB),
    // persist parent + ALL entries BEFORE anchoring on-chain so a mid-persist crash never
    // leaves an anchored-but-incomplete `"persisting"` row. Only anchor pre-insert when
    // `update` is unavailable (e.g. minimal unit-test mocks).
    if (!canTrackPersistingStatus) {
      await runOnChainAnchoring();
    }

    const initialStatus = canTrackPersistingStatus
      ? "persisting"
      : solanaTxSig || onChainSnapshotPda
        ? "anchored"
        : "indexed";

    // 9. Persist parent snapshot in a fast transaction, then insert `ReputationSnapshotEntry`
    //    rows in separate chunked transactions (`SNAPSHOT_ENTRY_CHUNK_SIZE = 1_000`) with
    //    `merkleProof: []` so 50k+ users never hit Prisma's 5s interactive transaction timeout
    //    or bloat Postgres with ~75–90 GB/yr of redundant Merkle proof JSON.
    try {
      const persisted = await prisma.$transaction(async (tx) => {
        if (typeof tx.$executeRaw === "function") {
          const lockKey = `reputation-snapshot:${epochDate}`;
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`;
        }

        const existingInTx = await tx.reputationSnapshot.findUnique({
          where: { epochDate },
        });
        if (!force && existingInTx && existingInTx.status !== "persisting") {
          return { snapshot: existingInTx, alreadyExisted: true, needsEntries: false };
        }
        if (!force && existingInTx && existingInTx.status === "persisting") {
          if (
            !lease.acquired &&
            !isPersistingRowStale(existingInTx as PersistingTimestampRow)
          ) {
            throw new SnapshotInProgressError(epochDate);
          }
          if (existingInTx.reputationRoot.toLowerCase() === reputationRoot.toLowerCase()) {
            if (typeof tx.reputationSnapshot?.updateMany === "function") {
              await tx.reputationSnapshot.updateMany({
                where: { id: existingInTx.id, status: "persisting" },
                data: { updatedAt: new Date() },
              });
            }
            return { snapshot: existingInTx, alreadyExisted: false, needsEntries: true };
          }
          if (existingInTx.solanaTxSig || existingInTx.onChainSnapshotPda) {
            throw new SnapshotRootConflictError(
              `Cannot overwrite anchored persisting ReputationSnapshot for ${epochDate}: already bound on-chain (${existingInTx.onChainSnapshotPda ?? existingInTx.solanaTxSig})`,
            );
          }
          await tx.reputationSnapshot.deleteMany({ where: { epochDate } });
        }
        if (force && existingInTx) {
          if (
            existingInTx.status === "persisting" &&
            !lease.acquired &&
            !isPersistingRowStale(existingInTx as PersistingTimestampRow)
          ) {
            throw new SnapshotInProgressError(epochDate);
          }
          if (existingInTx.solanaTxSig || existingInTx.onChainSnapshotPda) {
            throw new SnapshotRootConflictError(
              `Cannot force-overwrite anchored ReputationSnapshot for ${epochDate}: already bound on-chain (${existingInTx.onChainSnapshotPda ?? existingInTx.solanaTxSig})`,
            );
          }
          const distRefs =
            typeof tx.prizePoolDistribution?.count === "function"
              ? await tx.prizePoolDistribution.count({
                  where: { reputationSnapshotId: existingInTx.id },
                })
              : 0;
          if (distRefs > 0) {
            throw new SnapshotRootConflictError(
              `Cannot force-overwrite ReputationSnapshot for ${epochDate}: referenced by ${distRefs} PrizePoolDistribution record(s)`,
            );
          }
          invalidateSnapshotProofCache(existingInTx.id);
          await tx.reputationSnapshot.deleteMany({ where: { epochDate } });
        }

        const created = await tx.reputationSnapshot.create({
          data: {
            epochDate,
            epochYyyymmdd,
            reputationRoot,
            leafCount: builtEntries.length,
            totalKarma,
            totalReputationMicroUsdc,
            manifestCid,
            manifestCidHash,
            arweaveTxId,
            solanaTxSig,
            solanaSlot,
            onChainSnapshotPda,
            status: initialStatus,
          },
        });

        return { snapshot: created, alreadyExisted: false, needsEntries: true };
      });

      if (!persisted.needsEntries) {
        return serializeSnapshotSummary(persisted.snapshot, {
          alreadyExisted: persisted.alreadyExisted,
        });
      }

      invalidateSnapshotProofCache(persisted.snapshot.id);

      for (let i = 0; i < builtEntries.length; i += SNAPSHOT_ENTRY_CHUNK_SIZE) {
        const slice = builtEntries.slice(i, i + SNAPSHOT_ENTRY_CHUNK_SIZE);
        const chunkRows = slice.map((e) => ({
          snapshotId: persisted.snapshot.id,
          leafIndex: e.leafIndex,
          walletAddress: e.walletAddress,
          ethWalletAddress: e.ethWalletAddress,
          userId: e.userId,
          username: e.username,
          karma: e.karma,
          protocolReputationScore: e.protocolReputationScore,
          reputationMicroUsdc: e.reputationMicroUsdc,
          commentCount: e.commentCount,
          upvotesReceived: e.upvotesReceived,
          downvotesReceived: e.downvotesReceived,
          streakDays: e.streakDays,
          flags: e.flags,
          humanityVerified: e.humanityVerified,
          gitcoinVerified: e.gitcoinVerified,
          og69Verified: e.og69Verified,
          pohEligible: e.pohEligible,
          leafHex: e.leafHex,
          leafHash: e.leafHash,
          merkleProof: [] as string[],
        }));
        await persistSnapshotEntryChunkWithRetry(chunkRows);
      }

      // C-3 & H-6: Verify exact entry count BEFORE anchoring or flipping status out of "persisting".
      await verifyPersistedEntryCount(persisted.snapshot.id, builtEntries.length);

      let finalSnapshot = persisted.snapshot;
      if (canTrackPersistingStatus) {
        // Anchor on-chain ONLY after all entries are safely persisted (unless already anchored).
        if (!persisted.snapshot.solanaTxSig && !persisted.snapshot.onChainSnapshotPda) {
          await runOnChainAnchoring();
        }
        const effectiveSolanaTxSig =
          solanaTxSig ?? persisted.snapshot.solanaTxSig ?? null;
        const effectiveSolanaSlot =
          solanaSlot ?? persisted.snapshot.solanaSlot ?? null;
        const effectiveOnChainPda =
          onChainSnapshotPda ?? persisted.snapshot.onChainSnapshotPda ?? null;
        // H-6: Derive finalStatus strictly from actual anchored pointers on the row.
        const finalStatus =
          effectiveSolanaTxSig || effectiveOnChainPda ? "anchored" : "indexed";

        finalSnapshot = await prisma.reputationSnapshot.update({
          where: { id: persisted.snapshot.id },
          data: {
            status: finalStatus,
            solanaTxSig: effectiveSolanaTxSig,
            solanaSlot: effectiveSolanaSlot,
            onChainSnapshotPda: effectiveOnChainPda,
          },
        });
      }

      // Warm compact flat Uint8Array LRU Merkle proof cache so immediate proof lookups hit RAM in <1ms
      setCachedSnapshotTree({
        snapshotId: finalSnapshot.id,
        reputationRoot: reputationRoot.toLowerCase(),
        leafCount,
        nodes: flatTree.nodes,
        layerOffsets: flatTree.layerOffsets,
        layerLengths: flatTree.layerLengths,
        expiresAt: Date.now() + SNAPSHOT_PROOF_CACHE_TTL_MS,
      });

      return serializeSnapshotSummary(finalSnapshot, {
        alreadyExisted: false,
      });
    } catch (err) {
      if (!force && (err as { code?: string })?.code === "P2002") {
        const winner = await prisma.reputationSnapshot.findUnique({
          where: { epochDate },
        });
        if (winner && winner.status !== "persisting") {
          return serializeSnapshotSummary(winner, { alreadyExisted: true });
        }
      }
      throw err;
    }
  } finally {
    await lease.release();
  }
}

/**
 * Returns the existing `ReputationSnapshot` for `epochDate`, or builds & anchors it on demand.
 */
export async function ensureReputationSnapshotForEpoch(
  epochDate = getUtcEpochDate(),
): Promise<ReputationSnapshotSummary> {
  const existing = await prisma.reputationSnapshot.findUnique({
    where: { epochDate },
  });
  if (
    existing &&
    existing.status !== "persisting" &&
    (existing.status === "anchored" ||
      Boolean(existing.solanaTxSig) ||
      Boolean(existing.onChainSnapshotPda))
  ) {
    return serializeSnapshotSummary(existing, { alreadyExisted: true });
  }
  return createAndAnchorReputationSnapshot(epochDate);
}

/**
 * Returns the requested epoch's `ReputationSnapshot` summary (when `epochDate` is provided)
 * or the most recent non-persisting `ReputationSnapshot` summary, or `null` if none exists.
 */
export async function getLatestReputationSnapshot(
  epochDate?: string,
): Promise<ReputationSnapshotSummary | null> {
  const cleanEpoch = epochDate?.trim();
  if (cleanEpoch) {
    epochDateToYyyymmdd(cleanEpoch);
    const row = await prisma.reputationSnapshot.findUnique({
      where: { epochDate: cleanEpoch },
    });
    if (!row || row.status === "persisting") return null;
    return serializeSnapshotSummary(row);
  }
  const row = await prisma.reputationSnapshot.findFirst({
    where: { status: { not: "persisting" } },
    orderBy: [{ epochYyyymmdd: "desc" }, { createdAt: "desc" }],
  });
  if (!row) return null;
  return serializeSnapshotSummary(row);
}

/**
 * Returns a Solana wallet's canonical 77-byte leaf + RFC-6962 Merkle proof for `epochDate`
 * (or the latest snapshot containing that wallet when `epochDate` is omitted).
 * Computes the RFC-6962 inclusion proof on demand (via bounded LRU snapshot cache) whenever
 * `entry.merkleProof` is empty/missing.
 */
export async function getWalletReputationProof(
  wallet: string,
  epochDate?: string,
): Promise<WalletReputationProofResponse | null> {
  const trimmedWallet = wallet.trim();
  if (!trimmedWallet || !isValidSolanaPubkey(trimmedWallet)) {
    return null;
  }

  let normalizedEpochDate: string | undefined;
  if (epochDate && epochDate.trim()) {
    // Validate format strictly before querying
    epochDateToYyyymmdd(epochDate.trim());
    normalizedEpochDate = epochDate.trim();
  }

  const entry = await prisma.reputationSnapshotEntry.findFirst({
    where: {
      walletAddress: trimmedWallet,
      snapshot: {
        status: { not: "persisting" },
        ...(normalizedEpochDate ? { epochDate: normalizedEpochDate } : {}),
      },
    },
    orderBy: { snapshot: { epochYyyymmdd: "desc" } },
    include: { snapshot: true },
  });

  if (!entry) return null;

  const proofArr = await resolveSnapshotEntryMerkleProof({
    snapshotId: entry.snapshotId,
    leafIndex: entry.leafIndex,
    leafHash: entry.leafHash,
    storedProof: entry.merkleProof,
    expectedRoot: entry.snapshot.reputationRoot,
    leafCount: entry.snapshot.leafCount,
  });
  const snapshotSummary = serializeSnapshotSummary(entry.snapshot);
  const reputationUsdc =
    Math.round((Number(entry.reputationMicroUsdc) / 1_000_000) * 100) / 100;
  const syncedAtIso = entry.syncedAt ? entry.syncedAt.toISOString() : null;

  const entrySummary: WalletReputationProofEntry = {
    walletAddress: entry.walletAddress,
    ethWalletAddress: entry.ethWalletAddress,
    username: entry.username,
    karma: entry.karma.toString(),
    protocolReputationScore: entry.protocolReputationScore,
    reputationMicroUsdc: entry.reputationMicroUsdc.toString(),
    reputationUsdc,
    commentCount: entry.commentCount,
    upvotesReceived: entry.upvotesReceived,
    downvotesReceived: entry.downvotesReceived,
    streakDays: entry.streakDays,
    flags: entry.flags,
    humanityVerified: entry.humanityVerified,
    gitcoinVerified: entry.gitcoinVerified,
    og69Verified: entry.og69Verified,
    pohEligible: entry.pohEligible,
    leafIndex: entry.leafIndex,
    leafHex: entry.leafHex,
    leafHash: entry.leafHash,
    merkleProof: proofArr,
    syncedToPdaTxSig: entry.syncedToPdaTxSig,
    syncedAt: syncedAtIso,
  };

  return {
    wallet: entry.walletAddress,
    ethWalletAddress: entry.ethWalletAddress,
    username: entry.username,
    epochDate: entry.snapshot.epochDate,
    epochYyyymmdd: entry.snapshot.epochYyyymmdd,
    reputationRoot: entry.snapshot.reputationRoot,
    leafCount: entry.snapshot.leafCount,
    leafIndex: entry.leafIndex,
    leafHex: entry.leafHex,
    leafHash: entry.leafHash,
    merkleProof: proofArr,
    manifestCid: entry.snapshot.manifestCid,
    arweaveTxId: entry.snapshot.arweaveTxId,
    arweaveUrl: snapshotSummary.arweaveUrl,
    solanaTxSig: entry.snapshot.solanaTxSig,
    solscanUrl: snapshotSummary.solscanUrl,
    onChainSnapshotPda: entry.snapshot.onChainSnapshotPda,
    snapshot: snapshotSummary,
    entry: entrySummary,
    metrics: {
      karma: entry.karma.toString(),
      protocolReputationScore: entry.protocolReputationScore,
      reputationMicroUsdc: entry.reputationMicroUsdc.toString(),
      reputationUsdc,
      commentCount: entry.commentCount,
      upvotesReceived: entry.upvotesReceived,
      downvotesReceived: entry.downvotesReceived,
      streakDays: entry.streakDays,
      flags: entry.flags,
      humanityVerified: entry.humanityVerified,
      gitcoinVerified: entry.gitcoinVerified,
      og69Verified: entry.og69Verified,
      pohEligible: entry.pohEligible,
    },
    syncedToPdaTxSig: entry.syncedToPdaTxSig,
    syncedAt: syncedAtIso,
  };
}

/**
 * Builds an unsigned Solana transaction invoking `sync_user_profile_from_snapshot`
 * on the `comment-protocol` program with the wallet's verified 77-byte leaf + RFC-6962 proof.
 */
export async function prepareSyncUserProfileFromSnapshotTx(
  wallet: string,
  epochDate?: string,
  feePayerWallet?: string,
): Promise<{
  transaction: string;
  snapshotPda: string;
  userProfilePda: string;
  epochDate: string;
  epochYyyymmdd: number;
  reputationRoot: string;
  leafHash: string;
  leafIndex: number;
  profileExistsOnChain: boolean;
  snapshotExistsOnChain: boolean;
}> {
  const programId = getCommentProtocolProgramId();
  if (!programId) {
    throw new Error("COMMENT_PROTOCOL_PROGRAM_ID is not configured");
  }

  const trimmedWallet = wallet.trim();
  if (!isValidSolanaPubkey(trimmedWallet)) {
    throw new Error("Invalid Solana wallet address");
  }

  const proof = await getWalletReputationProof(trimmedWallet, epochDate);
  if (!proof) {
    throw new Error("No reputation snapshot proof found for this wallet");
  }

  const verified = await verifyReputationLeafProofAsync(
    proof.leafHex,
    proof.leafIndex,
    proof.merkleProof,
    proof.reputationRoot,
    proof.leafCount,
  );
  if (!verified.valid) {
    throw new Error(
      `Snapshot proof verification failed: ${verified.reason ?? "invalid proof"}`,
    );
  }

  const ownerPk = new PublicKey(trimmedWallet);
  const feePayerPk =
    feePayerWallet && isValidSolanaPubkey(feePayerWallet.trim())
      ? new PublicKey(feePayerWallet.trim())
      : ownerPk;

  const configPda = findConfigPda(programId);
  const snapshotPda = findReputationSnapshotPda(
    programId,
    configPda,
    proof.epochYyyymmdd,
  );
  const userProfilePda = findUserProfilePda(programId, configPda, ownerPk);

  const ix = buildSyncUserProfileFromSnapshotInstruction({
    programId,
    configPda,
    reputationSnapshotPda: snapshotPda,
    userProfilePda,
    payer: feePayerPk,
    userOwner: ownerPk,
    epochYyyymmdd: proof.epochYyyymmdd,
    leafBytes: hexToBytes(proof.leafHex, 77),
    leafIndex: proof.leafIndex,
    merkleProof: proof.merkleProof.map((h) => hexToBytes(h, 32)),
  });

  const connection = createSolanaConnection("confirmed", 15_000);
  const tx = new Transaction().add(ix);
  // L-V4-02: Prepend dynamic priority fees BEFORE fetching latest blockhash
  await prependPriorityFeeInstructions(tx, {
    rpcUrl: connection.rpcEndpoint,
    feePayer: feePayerPk,
    computeUnitLimit: 150_000,
  });

  const [profileAcct, snapshotAcct, latestBlockhash] = await Promise.all([
    connection.getAccountInfo(userProfilePda).catch(() => null),
    connection.getAccountInfo(snapshotPda).catch(() => null),
    connection.getLatestBlockhash("confirmed"),
  ]);

  tx.feePayer = feePayerPk;
  tx.recentBlockhash = latestBlockhash.blockhash;
  tx.lastValidBlockHeight = latestBlockhash.lastValidBlockHeight;

  return {
    transaction: tx
      .serialize({ requireAllSignatures: false, verifySignatures: false })
      .toString("base64"),
    snapshotPda: snapshotPda.toBase58(),
    userProfilePda: userProfilePda.toBase58(),
    epochDate: proof.epochDate,
    epochYyyymmdd: proof.epochYyyymmdd,
    reputationRoot: proof.reputationRoot,
    leafHash: proof.leafHash,
    leafIndex: proof.leafIndex,
    profileExistsOnChain: Boolean(profileAcct?.data?.length),
    snapshotExistsOnChain: Boolean(snapshotAcct?.data?.length),
  };
}
