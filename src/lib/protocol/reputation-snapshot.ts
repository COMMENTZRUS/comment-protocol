import crypto from "node:crypto";
import {
  buildRfc6962MerkleTree,
  getRfc6962MerkleProof,
  parseSolanaEd25519Keypair,
  rfc6962LeafHash,
  verifyRfc6962MerkleProof,
} from "@ftdp/da-anchor";
import { Keypair, PublicKey, Transaction } from "@solana/web3.js";
import { prisma } from "@/lib/prisma";
import { hasActiveGitcoinVerification } from "@/lib/poh/gitcoin-passport";
import { hasActiveHumanityVerification } from "@/lib/poh/humanity-protocol";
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
import { arweaveTxUrl, uploadJsonToArweave } from "./arweave";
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
export const SNAPSHOT_PROOF_CACHE_MAX_ENTRIES = 5;
export const SNAPSHOT_PROOF_CACHE_TTL_MS = 10 * 60 * 1_000;
const HEX32_RE = /^[0-9a-f]{64}$/i;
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
    }
    return null;
  }

  const baseRaw = (process.env.TOPNEWS_API_URL || DEFAULT_TOPNEWS_API_URL)
    .trim()
    .replace(/\/+$/, "");
  try {
    const parsed = new URL(baseRaw);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    const basePath = parsed.pathname.replace(/\/+$/, "");
    return {
      url: `${parsed.origin}${basePath}/pools/reputation-snapshot-feed`,
      secret: selected.secret,
      secretSource: selected.secretSource,
    };
  } catch {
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

/**
 * Inspects any existing on-chain `ReputationSnapshot` PDA for `epochYyyymmdd` BEFORE
 * pinning IPFS/Arweave or anchoring SPL Memo so root conflicts fail fast with 409 (C-V4-09, M-V4-24).
 */
async function precheckOnChainSnapshotPdaConflict(params: {
  epochYyyymmdd: number;
  reputationRootHex: string;
  force?: boolean;
}): Promise<{ existingPda: string | null }> {
  if (process.env.REPUTATION_PDA_SYNC_ENABLED !== "true") {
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
}): Promise<string | null> {
  if (process.env.REPUTATION_PDA_SYNC_ENABLED !== "true") {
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
      return snapshotPda.toBase58();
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

    if (privyWallet) {
      await signAndSendSolanaTxViaPrivy(new Transaction().add(ix), connection, {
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
    }

    return snapshotPda.toBase58();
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
  leafHashes: string[];
  layers: Buffer[][];
  expiresAt: number;
}

const snapshotTreeCache = new Map<string, CachedSnapshotMerkleTree>();
const snapshotTreeInFlight = new Map<string, Promise<CachedSnapshotMerkleTree>>();

export function clearSnapshotProofCache(): void {
  snapshotTreeCache.clear();
  snapshotTreeInFlight.clear();
}

export function invalidateSnapshotProofCache(snapshotId: string): void {
  if (snapshotId) {
    snapshotTreeCache.delete(snapshotId);
  }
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

  const loadPromise = (async (): Promise<CachedSnapshotMerkleTree> => {
    const leafHashes: string[] = [];
    let lastLeafIndex = -1;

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

      for (const row of page) {
        if (row.leafIndex !== leafHashes.length) {
          throw new Error(
            `Snapshot ${snapshotId} has non-contiguous leafIndex: expected ${leafHashes.length}, got ${row.leafIndex}`,
          );
        }
        if (typeof row.leafHash !== "string" || !HEX32_RE.test(row.leafHash)) {
          throw new Error(
            `Snapshot ${snapshotId} has invalid leafHash at index ${row.leafIndex}`,
          );
        }
        leafHashes.push(row.leafHash.toLowerCase());
      }

      const nextLast = page[page.length - 1]?.leafIndex ?? lastLeafIndex;
      if (page.length < SNAPSHOT_LEAF_FETCH_PAGE_SIZE || nextLast <= lastLeafIndex) {
        break;
      }
      lastLeafIndex = nextLast;
    }

    if (leafHashes.length === 0) {
      throw new Error(`Snapshot ${snapshotId} contains no entries for Merkle proof reconstruction`);
    }
    if (
      expectedLeafCount !== undefined &&
      expectedLeafCount > 0 &&
      leafHashes.length !== expectedLeafCount
    ) {
      throw new Error(
        `Snapshot ${snapshotId} leaf count mismatch: expected ${expectedLeafCount}, loaded ${leafHashes.length}`,
      );
    }

    const leafBuffers = leafHashes.map((h) => Buffer.from(h, "hex"));
    const tree = buildRfc6962MerkleTree(leafBuffers);
    if (tree.rootHex.toLowerCase() !== expectedRootHex.toLowerCase()) {
      throw new Error(
        `Snapshot ${snapshotId} reconstructed Merkle root (${tree.rootHex}) does not match anchored root (${expectedRootHex})`,
      );
    }

    const entry: CachedSnapshotMerkleTree = {
      snapshotId,
      reputationRoot: tree.rootHex.toLowerCase(),
      leafHashes,
      layers: tree.layers,
      expiresAt: Date.now() + SNAPSHOT_PROOF_CACHE_TTL_MS,
    };
    setCachedSnapshotTree(entry);
    return entry;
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
 * - Computes the proof on-demand from cached `(leafIndex, leafHash)` layers when `storedProof` is empty/missing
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
  if (params.leafIndex < 0 || params.leafIndex >= tree.leafHashes.length) {
    throw new Error(
      `leafIndex ${params.leafIndex} out of bounds for snapshot ${params.snapshotId} (${tree.leafHashes.length} leaves)`,
    );
  }
  if (tree.leafHashes[params.leafIndex] !== normalizedLeafHash) {
    throw new Error(
      `Snapshot ${params.snapshotId} leafHash mismatch at leafIndex ${params.leafIndex}`,
    );
  }

  const proof = getRfc6962MerkleProof(tree.layers, params.leafIndex);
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
  og69Verified: boolean;
};

/**
 * Loads all Comment Protocol users with a Solana wallet via deterministic keyset pagination
 * (`orderBy: { id: "asc" }`, `take: SNAPSHOT_USER_PAGE_SIZE`, `cursor: { id: lastId }, skip: 1`)
 * so 50k–500k+ user tables never OOM or time out a single unbounded `findMany`.
 */
async function loadCommentProtocolUsersPaginated(): Promise<SnapshotSourceUser[]> {
  const users: SnapshotSourceUser[] = [];
  let cursorId: string | undefined;

  while (true) {
    const page = await prisma.user.findMany({
      where: { walletAddress: { not: null } },
      orderBy: { id: "asc" },
      take: SNAPSHOT_USER_PAGE_SIZE,
      ...(cursorId ? { cursor: { id: cursorId }, skip: 1 } : {}),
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
 * IPFS + Arweave, anchors via Solana SPL Memo v2 (+ optional `comment-protocol` PDA),
 * and persists the daily cross-ecosystem Reputation Snapshot for `epochDate`.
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
  if (!force && existingBeforeBuild && existingBeforeBuild.status !== "persisting") {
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

  // 1. Load all Comment Protocol users via keyset pagination + TopNews feed in parallel
  const [cpUsersRaw, topNewsByWallet] = await Promise.all([
    loadCommentProtocolUsersPaginated(),
    fetchTopNewsSnapshotFeed(),
  ]);

  const cpUsers = cpUsersRaw.filter(
    (u): u is typeof u & { walletAddress: string } =>
      tryDecodeValidSolanaWallet(u.walletAddress) !== null,
  );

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
    const seenUnlinkedWallets = new Set<string>();

    for (const chunk of userChunks) {
      const ids = chunk.map((u) => u.id);
      const wallets = Array.from(
        new Set(
          chunk
            .map((u) => u.walletAddress.trim())
            .filter((w) => {
              if (!w || seenUnlinkedWallets.has(w)) return false;
              seenUnlinkedWallets.add(w);
              return true;
            }),
        ),
      );

      const [
        webGroup,
        memeGroup,
        protoGroup,
        unlinkedGroup,
        computedStreaks,
      ] = await Promise.all([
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
        wallets.length > 0
          ? prisma.protocolComment.groupBy({
              by: ["authorWallet"],
              where: {
                userId: null,
                authorWallet: { in: wallets },
              },
              _count: { _all: true },
              _sum: { upvotes: true, downvotes: true },
            })
          : Promise.resolve([]),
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
      for (const row of unlinkedGroup) {
        protoUnlinkedByWallet.set(row.authorWallet, {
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

    const cpHumanity = hasActiveHumanityVerification(cpUser);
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

  // 5. Build RFC-6962 Merkle tree via @ftdp/da-anchor (do NOT materialize per-user proof arrays
  //    in RAM or Postgres; proofs are computed on-demand from cached leaf hashes in <1ms).
  const leafHashBuffers = mergedRecords.map((rec) => rfc6962LeafHash(rec.leafBytes));
  const tree = buildRfc6962MerkleTree(leafHashBuffers);
  const reputationRoot = tree.rootHex;

  let totalKarma = BigInt(0);
  let totalReputationMicroUsdc = BigInt(0);

  const builtEntries = mergedRecords.map((rec, leafIndex) => {
    totalKarma = clampI64(totalKarma + rec.karma);
    totalReputationMicroUsdc = clampU64(totalReputationMicroUsdc + rec.reputationMicroUsdc);
    const leafHash = leafHashBuffers[leafIndex].toString("hex");
    return {
      ...rec,
      leafIndex,
      leafHash,
    };
  });

  // If resuming a crashed `"persisting"` snapshot with an immutable on-chain anchor whose
  // root no longer matches, refuse to overwrite BEFORE pinning IPFS/Arweave or anchoring.
  const canResumeExistingPersisting =
    !force &&
    existingBeforeBuild !== null &&
    existingBeforeBuild.status === "persisting" &&
    existingBeforeBuild.reputationRoot.toLowerCase() === reputationRoot.toLowerCase() &&
    Boolean(existingBeforeBuild.manifestCid);

  if (
    !force &&
    existingBeforeBuild &&
    existingBeforeBuild.status === "persisting" &&
    (existingBeforeBuild.solanaTxSig || existingBeforeBuild.onChainSnapshotPda) &&
    existingBeforeBuild.reputationRoot.toLowerCase() !== reputationRoot.toLowerCase()
  ) {
    throw new SnapshotRootConflictError(
      `Interrupted ReputationSnapshot for ${epochDate} is already anchored on-chain with root ${existingBeforeBuild.reputationRoot}, refusing overwrite with root ${reputationRoot}`,
    );
  }

  // M-V4-24: Check on-chain PDA root conflicts BEFORE pinning IPFS/Arweave or anchoring Solana Memo!
  await precheckOnChainSnapshotPdaConflict({
    epochYyyymmdd,
    reputationRootHex: reputationRoot,
    force,
  });

  let manifestCid: string | null = existingBeforeBuild?.manifestCid ?? null;
  let manifestCidHash: string | null = existingBeforeBuild?.manifestCidHash ?? null;
  let arweaveTxId: string | null = existingBeforeBuild?.arweaveTxId ?? null;
  let solanaTxSig: string | null = existingBeforeBuild?.solanaTxSig ?? null;
  let solanaSlot: bigint | null = existingBeforeBuild?.solanaSlot ?? null;
  let onChainSnapshotPda: string | null = existingBeforeBuild?.onChainSnapshotPda ?? null;

  if (!canResumeExistingPersisting) {
    // 6. Dual-pin full JSON manifest to IPFS + Arweave
    const manifestObj = {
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

    const [ipfsResult, arweaveResult] = await Promise.all([
      pinJsonObject("reputation_snapshot.v1", manifestObj),
      uploadJsonToArweave("reputation_snapshot.v1", manifestObj, [
        { name: "Epoch-Date", value: epochDate },
        { name: "Epoch-Yyyymmdd", value: String(epochYyyymmdd) },
        { name: "Reputation-Root", value: reputationRoot },
        { name: "Leaf-Count", value: String(builtEntries.length) },
      ]),
    ]);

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

    manifestCid = ipfsResult.cid;
    manifestCidHash = ipfsResult.cidHash;
    arweaveTxId = arweaveResult?.arweaveTxId ?? null;

    // 7. Anchor compact SPL Memo v2 payload (strictly <= 566 bytes)
    const memoPayload = buildCompactReputationMemoPayload({
      epochDate,
      reputationRoot,
      leafCount: builtEntries.length,
      manifestCid,
      arweaveTxId,
    });

    solanaTxSig = null;
    solanaSlot = null;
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

    // 8. Optional on-chain `comment-protocol` PDA write when REPUTATION_PDA_SYNC_ENABLED === "true"
    onChainSnapshotPda = manifestCidHash
      ? await maybeRecordOnChainCommentProtocolSnapshotPda({
          epochYyyymmdd,
          reputationRootHex: reputationRoot,
          manifestCidHashHex: manifestCidHash,
          leafCount: builtEntries.length,
          force,
        })
      : null;
  }

  const finalStatus = solanaTxSig || onChainSnapshotPda ? "anchored" : "indexed";
  const canTrackPersistingStatus =
    typeof prisma.reputationSnapshot?.update === "function";
  const initialStatus = canTrackPersistingStatus ? "persisting" : finalStatus;

  // 9. Persist parent snapshot in a fast transaction, then insert `ReputationSnapshotEntry`
  //    rows in separate chunked transactions (`SNAPSHOT_ENTRY_CHUNK_SIZE = 1_000`) with
  //    `merkleProof: []` so 50k+ users never hit Prisma's 5s interactive transaction timeout
  //    or bloat Postgres with ~75–90 GB/yr of redundant Merkle proof JSON.
  try {
    const persisted = await prisma.$transaction(async (tx) => {
      if (typeof tx.$executeRaw === "function") {
        const lockKey = `reputation-snapshot:${epochDate}`;
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`;
      }

      const existingInTx = await tx.reputationSnapshot.findUnique({
        where: { epochDate },
      });
      if (!force && existingInTx && existingInTx.status !== "persisting") {
        return { snapshot: existingInTx, alreadyExisted: true, needsEntries: false };
      }
      if (!force && existingInTx && existingInTx.status === "persisting") {
        if (existingInTx.reputationRoot.toLowerCase() === reputationRoot.toLowerCase()) {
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

    let finalSnapshot = persisted.snapshot;
    if (canTrackPersistingStatus && persisted.snapshot.status !== finalStatus) {
      finalSnapshot = await prisma.reputationSnapshot.update({
        where: { id: persisted.snapshot.id },
        data: { status: finalStatus },
      });
    }

    // Warm bounded LRU Merkle proof cache so immediate proof lookups hit RAM in <1ms
    setCachedSnapshotTree({
      snapshotId: finalSnapshot.id,
      reputationRoot: reputationRoot.toLowerCase(),
      leafHashes: builtEntries.map((e) => e.leafHash.toLowerCase()),
      layers: tree.layers,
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
  if (existing && existing.status !== "persisting") {
    return serializeSnapshotSummary(existing, { alreadyExisted: true });
  }
  return createAndAnchorReputationSnapshot(epochDate);
}

/**
 * Returns the most recent anchored `ReputationSnapshot` summary, or `null` if none exists yet.
 */
export async function getLatestReputationSnapshot(): Promise<ReputationSnapshotSummary | null> {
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
