import {
  buildRfc6962MerkleTree,
  getRfc6962MerkleProof,
  parseSolanaEd25519Keypair,
  rfc6962LeafHash,
} from "@ftdp/da-anchor";
import { Connection, Keypair, PublicKey, Transaction } from "@solana/web3.js";
import { prisma } from "@/lib/prisma";
import { hasActiveGitcoinVerification } from "@/lib/poh/gitcoin-passport";
import { hasActiveHumanityVerification } from "@/lib/poh/humanity-protocol";
import { getUtcEpochDate } from "@/lib/prize-pools/config";
import {
  getPrivySolanaServerWallet,
  signAndSendSolanaTxViaPrivy,
} from "@/lib/privy-server-wallets";
import { getSolanaRpcUrl } from "@/lib/solana-json-rpc";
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
  hexToBytes,
  isNonZeroBytes32,
  isReputationLeafPohEligible,
  verifyReputationLeafProofAsync,
} from "./reputation-leaf";
import { isValidSolanaPubkey } from "./signature";

const DEFAULT_TOPNEWS_API_URL = "https://topnews-api-production.up.railway.app";
export const TOPNEWS_FEED_TIMEOUT_MS = 20_000;
export const MIN_SNAPSHOT_FEED_SECRET_LENGTH = 24;
const MAX_SOLANA_MEMO_BYTES = 566;
const U32_MAX = 0xffffffff;
const I64_MIN = -(BigInt(1) << BigInt(63));
const I64_MAX = (BigInt(1) << BigInt(63)) - BigInt(1);
const U64_MAX = (BigInt(1) << BigInt(64)) - BigInt(1);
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
  if (value < BigInt(0)) return BigInt(0);
  if (value > U64_MAX) return U64_MAX;
  return value;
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
  secretSource: "TOPNEWS_SNAPSHOT_FEED_SECRET" | "L2_RANKING_SYNC_SECRET" | "CRON_SECRET";
} | null {
  const candidates: Array<{
    name: "TOPNEWS_SNAPSHOT_FEED_SECRET" | "L2_RANKING_SYNC_SECRET" | "CRON_SECRET";
    value: string | undefined;
  }> = [
    { name: "TOPNEWS_SNAPSHOT_FEED_SECRET", value: process.env.TOPNEWS_SNAPSHOT_FEED_SECRET },
    { name: "L2_RANKING_SYNC_SECRET", value: process.env.L2_RANKING_SYNC_SECRET },
    { name: "CRON_SECRET", value: process.env.CRON_SECRET },
  ];

  let selected: {
    secret: string;
    secretSource: "TOPNEWS_SNAPSHOT_FEED_SECRET" | "L2_RANKING_SYNC_SECRET" | "CRON_SECRET";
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

/** Offset of `reputation_root: [u8; 32]` in `comment-protocol` `ReputationSnapshot` PDA:
 *  8 (Anchor disc) + 32 (config Pubkey) + 4 (epoch_yyyymmdd u32) = 44. */
const ONCHAIN_SNAPSHOT_ROOT_OFFSET = 44;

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
    const connection = new Connection(getSolanaRpcUrl(), "confirmed");
    const existing = await connection.getAccountInfo(snapshotPda);
    if (existing && existing.owner.equals(programId)) {
      // M-10: Refuse force-overwriting DB when the immutable on-chain PDA already exists
      // with a different reputation root (would break all Merkle proofs against the PDA).
      if (existing.data.length >= ONCHAIN_SNAPSHOT_ROOT_OFFSET + 32) {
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
      await signAndSendSolanaTxViaPrivy(new Transaction().add(ix), connection);
    } else {
      const { blockhash, lastValidBlockHeight } =
        await connection.getLatestBlockhash("confirmed");
      const tx = new Transaction({
        feePayer: fallbackKeypair!.publicKey,
        blockhash,
        lastValidBlockHeight,
      }).add(ix);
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
      err instanceof Error ? err.message : String(err),
    );
    return null;
  }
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
  if (!force && existingBeforeBuild) {
    return serializeSnapshotSummary(existingBeforeBuild, { alreadyExisted: true });
  }

  // 1. Load all Comment Protocol users with a Solana wallet + TopNews feed in parallel
  const [cpUsersRaw, topNewsByWallet] = await Promise.all([
    prisma.user.findMany({
      where: { walletAddress: { not: null } },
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
    }),
    fetchTopNewsSnapshotFeed(),
  ]);

  const cpUsers = cpUsersRaw.filter(
    (u): u is typeof u & { walletAddress: string } =>
      tryDecodeValidSolanaWallet(u.walletAddress) !== null,
  );
  const cpUserIds = cpUsers.map((u) => u.id);
  const cpWallets = cpUsers.map((u) => u.walletAddress.trim());

  // 2. Batched Comment Protocol activity & streak queries (zero N+1)
  const [
    webCommentGroups,
    memeGroups,
    protoLinkedGroups,
    protoUnlinkedGroups,
    streakMap,
  ] =
    cpUserIds.length > 0
      ? await Promise.all([
          prisma.comment.groupBy({
            by: ["userId"],
            where: { userId: { in: cpUserIds } },
            _count: { _all: true },
            _sum: { score: true },
          }),
          prisma.meme.groupBy({
            by: ["userId"],
            where: { userId: { in: cpUserIds } },
            _count: { _all: true },
            _sum: { score: true },
          }),
          // M-14: Align PoH comment counting with `human-verification.ts` (count ALL protocol
          // comments including hidden ones, and exclude memes from commentCount).
          prisma.protocolComment.groupBy({
            by: ["userId"],
            where: { userId: { in: cpUserIds } },
            _count: { _all: true },
            _sum: { upvotes: true, downvotes: true },
          }),
          prisma.protocolComment.groupBy({
            by: ["authorWallet"],
            where: {
              userId: null,
              authorWallet: { in: cpWallets },
            },
            _count: { _all: true },
            _sum: { upvotes: true, downvotes: true },
          }),
          computeUserStreaksBatch(
            cpUsers.map((u) => ({
              id: u.id,
              walletAddress: u.walletAddress,
              ethWalletAddress: u.ethWalletAddress,
            })),
            { bypassCache: true },
          ),
        ])
      : [[], [], [], [], new Map()];

  const webCommentByUser = new Map<string, { count: number; scoreSum: number }>();
  for (const row of webCommentGroups) {
    webCommentByUser.set(row.userId, {
      count: row._count._all,
      scoreSum: row._sum.score ?? 0,
    });
  }
  const memeByUser = new Map<string, { count: number; scoreSum: number }>();
  for (const row of memeGroups) {
    memeByUser.set(row.userId, {
      count: row._count._all,
      scoreSum: row._sum.score ?? 0,
    });
  }
  const protoByUser = new Map<
    string,
    { count: number; upvotes: number; downvotes: number }
  >();
  for (const row of protoLinkedGroups) {
    if (!row.userId) continue;
    protoByUser.set(row.userId, {
      count: row._count._all,
      upvotes: row._sum.upvotes ?? 0,
      downvotes: row._sum.downvotes ?? 0,
    });
  }
  const protoUnlinkedByWallet = new Map<
    string,
    { count: number; upvotes: number; downvotes: number }
  >();
  for (const row of protoUnlinkedGroups) {
    protoUnlinkedByWallet.set(row.authorWallet, {
      count: row._count._all,
      upvotes: row._sum.upvotes ?? 0,
      downvotes: row._sum.downvotes ?? 0,
    });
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

  // 5. Build RFC-6962 Merkle tree via @ftdp/da-anchor
  const leafHashBuffers = mergedRecords.map((rec) => rfc6962LeafHash(rec.leafBytes));
  const tree = buildRfc6962MerkleTree(leafHashBuffers);
  const reputationRoot = tree.rootHex;

  let totalKarma = BigInt(0);
  let totalReputationMicroUsdc = BigInt(0);

  const builtEntries = mergedRecords.map((rec, leafIndex) => {
    totalKarma += rec.karma;
    totalReputationMicroUsdc += rec.reputationMicroUsdc;
    const leafHash = leafHashBuffers[leafIndex].toString("hex");
    const merkleProof = getRfc6962MerkleProof(tree.layers, leafIndex);
    return {
      ...rec,
      leafIndex,
      leafHash,
      merkleProof,
    };
  });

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

  let manifestCid: string | null = null;
  let manifestCidHash: string | null = null;
  let arweaveTxId: string | null = null;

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

  let solanaTxSig: string | null = null;
  let solanaSlot: bigint | null = null;
  try {
    const anchored = await anchorSolanaMemo(memoPayload);
    if (anchored) {
      solanaTxSig = anchored.sig;
      solanaSlot = BigInt(anchored.slot);
    }
  } catch (err) {
    console.error(
      "[reputation-snapshot] Solana SPL Memo v2 anchor failed:",
      err instanceof Error ? err.message : String(err),
    );
  }

  // M-10: Refuse `force=true` before anchoring/overwriting if DB already records an
  // immutable on-chain PDA with a mismatched reputation root.
  if (
    force &&
    existingBeforeBuild?.onChainSnapshotPda &&
    existingBeforeBuild.reputationRoot.toLowerCase() !== reputationRoot.toLowerCase()
  ) {
    throw new SnapshotRootConflictError(
      `Cannot force-overwrite ReputationSnapshot for ${epochDate}: immutable on-chain PDA ${existingBeforeBuild.onChainSnapshotPda} is bound to root ${existingBeforeBuild.reputationRoot} (new root ${reputationRoot})`,
    );
  }

  // 8. Optional on-chain `comment-protocol` PDA write when REPUTATION_PDA_SYNC_ENABLED === "true"
  const onChainSnapshotPda = manifestCidHash
    ? await maybeRecordOnChainCommentProtocolSnapshotPda({
        epochYyyymmdd,
        reputationRootHex: reputationRoot,
        manifestCidHashHex: manifestCidHash,
        leafCount: builtEntries.length,
        force,
      })
    : null;

  const status = solanaTxSig || onChainSnapshotPda ? "anchored" : "indexed";

  // 9. Persist snapshot + entries atomically in Prisma with Postgres advisory lock + P2002 recovery (M-10)
  try {
    const persisted = await prisma.$transaction(async (tx) => {
      if (typeof tx.$executeRaw === "function") {
        const lockKey = `reputation-snapshot:${epochDate}`;
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`;
      }

      const existingInTx = await tx.reputationSnapshot.findUnique({
        where: { epochDate },
      });
      if (!force && existingInTx) {
        return { snapshot: existingInTx, alreadyExisted: true };
      }
      if (
        force &&
        existingInTx?.onChainSnapshotPda &&
        existingInTx.reputationRoot.toLowerCase() !== reputationRoot.toLowerCase()
      ) {
        throw new SnapshotRootConflictError(
          `Cannot force-overwrite ReputationSnapshot for ${epochDate}: immutable on-chain PDA ${existingInTx.onChainSnapshotPda} is bound to root ${existingInTx.reputationRoot}`,
        );
      }

      if (force) {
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
          status,
        },
      });

      const BATCH_SIZE = 500;
      for (let i = 0; i < builtEntries.length; i += BATCH_SIZE) {
        const slice = builtEntries.slice(i, i + BATCH_SIZE);
        await tx.reputationSnapshotEntry.createMany({
          data: slice.map((e) => ({
            snapshotId: created.id,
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
            merkleProof: e.merkleProof,
          })),
        });
      }

      return { snapshot: created, alreadyExisted: false };
    });

    return serializeSnapshotSummary(persisted.snapshot, {
      alreadyExisted: persisted.alreadyExisted,
    });
  } catch (err) {
    if (!force && (err as { code?: string })?.code === "P2002") {
      const winner = await prisma.reputationSnapshot.findUnique({
        where: { epochDate },
      });
      if (winner) {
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
  if (existing) {
    return serializeSnapshotSummary(existing, { alreadyExisted: true });
  }
  return createAndAnchorReputationSnapshot(epochDate);
}

/**
 * Returns the most recent anchored `ReputationSnapshot` summary, or `null` if none exists yet.
 */
export async function getLatestReputationSnapshot(): Promise<ReputationSnapshotSummary | null> {
  const row = await prisma.reputationSnapshot.findFirst({
    orderBy: [{ epochYyyymmdd: "desc" }, { createdAt: "desc" }],
  });
  if (!row) return null;
  return serializeSnapshotSummary(row);
}

/**
 * Returns a Solana wallet's canonical 77-byte leaf + RFC-6962 Merkle proof for `epochDate`
 * (or the latest snapshot containing that wallet when `epochDate` is omitted).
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
      ...(normalizedEpochDate
        ? { snapshot: { epochDate: normalizedEpochDate } }
        : {}),
    },
    orderBy: { snapshot: { epochYyyymmdd: "desc" } },
    include: { snapshot: true },
  });

  if (!entry) return null;

  const proofArr = Array.isArray(entry.merkleProof)
    ? (entry.merkleProof.filter((x): x is string => typeof x === "string"))
    : [];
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
    epochYyyymmdd: proof.epochYyyymmdd,
    leafBytes: hexToBytes(proof.leafHex, 77),
    leafIndex: proof.leafIndex,
    merkleProof: proof.merkleProof.map((h) => hexToBytes(h, 32)),
  });

  const connection = new Connection(getSolanaRpcUrl(), "confirmed");
  const [profileAcct, snapshotAcct, latestBlockhash] = await Promise.all([
    connection.getAccountInfo(userProfilePda).catch(() => null),
    connection.getAccountInfo(snapshotPda).catch(() => null),
    connection.getLatestBlockhash("confirmed"),
  ]);

  const tx = new Transaction({
    feePayer: feePayerPk,
    blockhash: latestBlockhash.blockhash,
    lastValidBlockHeight: latestBlockhash.lastValidBlockHeight,
  }).add(ix);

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
