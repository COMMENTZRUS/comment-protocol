/**
 * Pure isomorphic TypeScript implementation of the canonical 77-byte `REPUTATION_LEAF_V1`
 * binary layout, RFC-6962 SHA-256 Merkle verification (WebCrypto / SubtleCrypto), and
 * deterministic on-chain share weight calculation.
 *
 * ZERO `node:*` imports — safe to import directly in browser React components, Next.js
 * Edge/Server routes, and Node.js Vitest suites. Matches the Solana Anchor Rust programs
 * (`usdc-prize-splitter` and `comment-protocol`) byte-for-byte.
 */

export const REPUTATION_LEAF_V1_VERSION = 1 as const;
export const REPUTATION_LEAF_V1_LEN = 77 as const;
export const POH_COMMENT_THRESHOLD = 100 as const;
export const MAX_SNAPSHOT_MERKLE_DEPTH = 32 as const;
export const MAX_SNAPSHOT_SHARE_WEIGHT = 10_000 as const;

export const FLAG_HUMANITY_VERIFIED = 0x01 as const;
export const FLAG_GITCOIN_VERIFIED = 0x02 as const;
export const FLAG_OG69_VERIFIED = 0x04 as const;
export const FLAG_POH_ELIGIBLE = 0x08 as const;
export const VALID_REPUTATION_FLAGS_MASK = 0x0f as const;

/** Active OG 69 founding member $100,000 USDC reputation boost (6-decimal micro-USDC). */
export const OG69_REPUTATION_BOOST_MICRO_USDC = BigInt("100000000000");

export type SnapshotWeightingMode = 0 | 1;

export interface ReputationLeafV1 {
  version: typeof REPUTATION_LEAF_V1_VERSION;
  epochYyyymmdd: number;
  wallet: string;
  walletBytes: Uint8Array;
  karma: bigint;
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
}

export interface EncodeReputationLeafV1Input {
  epochYyyymmdd: number;
  wallet: string | Uint8Array;
  karma: bigint | number;
  reputationMicroUsdc: bigint | number;
  commentCount: number;
  upvotesReceived: number;
  downvotesReceived: number;
  streakDays: number;
  humanityVerified?: boolean;
  gitcoinVerified?: boolean;
  og69Verified?: boolean;
  /** Optional explicit flags bitmask; when provided it is validated against PoH consistency rules. */
  flags?: number;
}

export interface ReputationLeafProofVerificationResult {
  valid: boolean;
  leafHashHex: string;
  decoded: ReputationLeafV1 | null;
  reason?: string;
}

const I64_MIN = -(BigInt(1) << BigInt(63));
const I64_MAX = (BigInt(1) << BigInt(63)) - BigInt(1);
const U64_MAX = (BigInt(1) << BigInt(64)) - BigInt(1);
const U32_MAX = 0xffffffff;

const BASE58_ALPHABET =
  "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const BASE58_MAP = (() => {
  const map = new Int16Array(128).fill(-1);
  for (let i = 0; i < BASE58_ALPHABET.length; i++) {
    map[BASE58_ALPHABET.charCodeAt(i)] = i;
  }
  return map;
})();

const HEX_CHARS = "0123456789abcdef";

/** Encodes raw bytes to lowercase hexadecimal string. */
export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    out += HEX_CHARS[(b >>> 4) & 0x0f] + HEX_CHARS[b & 0x0f];
  }
  return out;
}

/** Strictly decodes a hexadecimal string (optional leading `0x`) into a `Uint8Array`. */
export function hexToBytes(hex: string, expectedLength?: number): Uint8Array {
  if (typeof hex !== "string") {
    throw new Error("Expected hex string");
  }
  const clean = hex.startsWith("0x") || hex.startsWith("0X") ? hex.slice(2) : hex;
  if (clean.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(clean)) {
    throw new Error("Invalid hexadecimal string");
  }
  const byteLen = clean.length / 2;
  if (expectedLength !== undefined && byteLen !== expectedLength) {
    throw new Error(`Expected ${expectedLength} bytes, got ${byteLen}`);
  }
  const out = new Uint8Array(byteLen);
  for (let i = 0; i < byteLen; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/** Decodes a Base58-encoded Solana public key into exactly 32 raw bytes. */
export function base58ToBytes32(address: string): Uint8Array {
  if (typeof address !== "string") {
    throw new Error("Invalid Base58 address");
  }
  const trimmed = address.trim();
  if (trimmed.length === 0 || trimmed.length > 64) {
    throw new Error("Invalid Base58 address length");
  }

  let leadingZeros = 0;
  while (leadingZeros < trimmed.length && trimmed.charCodeAt(leadingZeros) === 49 /* '1' */) {
    leadingZeros++;
  }

  const size = Math.ceil((trimmed.length * 733) / 1000) + 1;
  const b256 = new Uint8Array(size);
  let length = 0;

  for (let i = leadingZeros; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    const val = code < 128 ? BASE58_MAP[code] : -1;
    if (val < 0) {
      throw new Error(`Invalid Base58 character at index ${i}`);
    }
    let carry = val;
    let j = 0;
    for (let k = size - 1; (carry !== 0 || j < length) && k >= 0; k--, j++) {
      carry += 58 * b256[k];
      b256[k] = carry & 0xff;
      carry >>>= 8;
    }
    length = j;
  }

  let firstNonZero = size - length;
  while (firstNonZero < size && b256[firstNonZero] === 0) {
    firstNonZero++;
  }

  const decodedLen = leadingZeros + (size - firstNonZero);
  if (decodedLen !== 32) {
    throw new Error(`Expected 32-byte Solana pubkey, got ${decodedLen} bytes`);
  }

  const out = new Uint8Array(32);
  let pos = leadingZeros;
  for (let i = firstNonZero; i < size; i++) {
    out[pos++] = b256[i];
  }
  return out;
}

/** Encodes exactly 32 raw bytes into a canonical Base58 Solana public key string. */
export function bytes32ToBase58(bytes: Uint8Array): string {
  if (!(bytes instanceof Uint8Array) || bytes.length !== 32) {
    throw new Error(`Expected 32-byte array, got ${bytes?.length ?? 0}`);
  }

  let leadingZeros = 0;
  while (leadingZeros < 32 && bytes[leadingZeros] === 0) {
    leadingZeros++;
  }

  const size = Math.ceil(((32 - leadingZeros) * 138) / 100) + 1;
  const b58 = new Uint8Array(size);
  let length = 0;

  for (let i = leadingZeros; i < 32; i++) {
    let carry = bytes[i];
    let j = 0;
    for (let k = size - 1; (carry !== 0 || j < length) && k >= 0; k--, j++) {
      carry += 256 * b58[k];
      b58[k] = carry % 58;
      carry = Math.floor(carry / 58);
    }
    length = j;
  }

  let firstNonZero = size - length;
  while (firstNonZero < size && b58[firstNonZero] === 0) {
    firstNonZero++;
  }

  let out = "1".repeat(leadingZeros);
  for (let i = firstNonZero; i < size; i++) {
    out += BASE58_ALPHABET[b58[i]];
  }
  return out;
}

/** Lexicographic unsigned byte comparator for canonical 32-byte Solana pubkey sorting. */
export function compareBytes32Lex(a: Uint8Array, b: Uint8Array): number {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return a.length - b.length;
}

/** Returns true if `bytes` has at least one non-zero byte. */
export function isNonZeroBytes32(bytes: Uint8Array): boolean {
  if (bytes.length !== 32) return false;
  for (let i = 0; i < 32; i++) {
    if (bytes[i] !== 0) return true;
  }
  return false;
}

/** Validates a Gregorian `YYYYMMDD` integer matching Rust `is_valid_epoch_yyyymmdd` (`2024..=2100`). */
export function isValidEpochYyyymmdd(epochYyyymmdd: number): boolean {
  if (!Number.isInteger(epochYyyymmdd) || epochYyyymmdd < 20240101 || epochYyyymmdd > 21001231) {
    return false;
  }
  const year = Math.floor(epochYyyymmdd / 10_000);
  const month = Math.floor((epochYyyymmdd % 10_000) / 100);
  const day = epochYyyymmdd % 100;
  if (year < 2024 || year > 2100 || month < 1 || month > 12 || day < 1) {
    return false;
  }
  const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  let maxDay: number;
  if (month === 2) {
    maxDay = isLeap ? 29 : 28;
  } else if (month === 4 || month === 6 || month === 9 || month === 11) {
    maxDay = 30;
  } else {
    maxDay = 31;
  }
  return day <= maxDay;
}

/** Converts a strict Gregorian `"YYYY-MM-DD"` string to integer `YYYYMMDD`. */
export function epochDateToYyyymmdd(epochDate: string): number {
  const trimmed = epochDate.trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (!m) {
    throw new Error(`Invalid epochDate format (expected YYYY-MM-DD): ${epochDate}`);
  }
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const num = year * 10_000 + month * 100 + day;
  if (!isValidEpochYyyymmdd(num)) {
    throw new Error(`Invalid Gregorian epochDate: ${epochDate}`);
  }
  return num;
}

/** Converts a validated integer `YYYYMMDD` to canonical `"YYYY-MM-DD"`. */
export function yyyymmddToEpochDate(epochYyyymmdd: number): string {
  if (!isValidEpochYyyymmdd(epochYyyymmdd)) {
    throw new Error(`Invalid Gregorian epochYyyymmdd: ${epochYyyymmdd}`);
  }
  const year = Math.floor(epochYyyymmdd / 10_000);
  const month = Math.floor((epochYyyymmdd % 10_000) / 100);
  const day = epochYyyymmdd % 100;
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/**
 * Enforces the 100-comment Proof of Humanity payout eligibility gate:
 * eligible iff `commentCount < 100 || humanityVerified || gitcoinVerified`.
 */
export function isReputationLeafPohEligible(params: {
  commentCount: number;
  humanityVerified: boolean;
  gitcoinVerified: boolean;
}): boolean {
  return (
    params.commentCount < POH_COMMENT_THRESHOLD ||
    params.humanityVerified ||
    params.gitcoinVerified
  );
}

/** Computes the canonical `flags` bitmask for a `REPUTATION_LEAF_V1` leaf. */
export function computeSnapshotFlags(params: {
  commentCount: number;
  humanityVerified: boolean;
  gitcoinVerified: boolean;
  og69Verified: boolean;
}): number {
  let flags = 0;
  if (params.humanityVerified) flags |= FLAG_HUMANITY_VERIFIED;
  if (params.gitcoinVerified) flags |= FLAG_GITCOIN_VERIFIED;
  if (params.og69Verified) flags |= FLAG_OG69_VERIFIED;
  if (isReputationLeafPohEligible(params)) flags |= FLAG_POH_ELIGIBLE;
  return flags;
}

function assertU32(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 0 || value > U32_MAX) {
    throw new Error(`${name} must be an integer in [0, ${U32_MAX}], got ${value}`);
  }
  return value;
}

function toBigIntChecked(value: bigint | number, name: string): bigint {
  if (typeof value === "bigint") return value;
  if (!Number.isSafeInteger(value)) {
    throw new Error(`${name} must be a bigint or safe integer`);
  }
  return BigInt(value);
}

/**
 * Encodes a `REPUTATION_LEAF_V1` entry into its exact canonical 77-byte little-endian binary payload.
 */
export function encodeReputationLeafV1(input: EncodeReputationLeafV1Input): Uint8Array {
  if (!isValidEpochYyyymmdd(input.epochYyyymmdd)) {
    throw new Error(`Invalid Gregorian epochYyyymmdd: ${input.epochYyyymmdd}`);
  }

  const walletBytes =
    typeof input.wallet === "string"
      ? base58ToBytes32(input.wallet)
      : new Uint8Array(input.wallet);
  if (walletBytes.length !== 32 || !isNonZeroBytes32(walletBytes)) {
    throw new Error("Wallet must be a valid non-zero 32-byte Solana public key");
  }

  const karma = toBigIntChecked(input.karma, "karma");
  if (karma < I64_MIN || karma > I64_MAX) {
    throw new Error(`karma out of i64 range: ${karma.toString()}`);
  }

  const reputationMicroUsdc = toBigIntChecked(
    input.reputationMicroUsdc,
    "reputationMicroUsdc",
  );
  if (reputationMicroUsdc < BigInt(0) || reputationMicroUsdc > U64_MAX) {
    throw new Error(
      `reputationMicroUsdc out of u64 range: ${reputationMicroUsdc.toString()}`,
    );
  }

  const commentCount = assertU32(input.commentCount, "commentCount");
  const upvotesReceived = assertU32(input.upvotesReceived, "upvotesReceived");
  const downvotesReceived = assertU32(input.downvotesReceived, "downvotesReceived");
  const streakDays = assertU32(input.streakDays, "streakDays");

  let flags: number;
  if (input.flags !== undefined) {
    if (
      !Number.isInteger(input.flags) ||
      input.flags < 0 ||
      (input.flags & ~VALID_REPUTATION_FLAGS_MASK) !== 0
    ) {
      throw new Error(`Invalid flags bitmask: 0x${Number(input.flags).toString(16)}`);
    }
    const humanityVerified = (input.flags & FLAG_HUMANITY_VERIFIED) !== 0;
    const gitcoinVerified = (input.flags & FLAG_GITCOIN_VERIFIED) !== 0;
    const expectedEligible = isReputationLeafPohEligible({
      commentCount,
      humanityVerified,
      gitcoinVerified,
    });
    const actualEligible = (input.flags & FLAG_POH_ELIGIBLE) !== 0;
    if (actualEligible !== expectedEligible) {
      throw new Error("FLAG_POH_ELIGIBLE does not match commentCount and PoH flags");
    }
    flags = input.flags;
  } else {
    flags = computeSnapshotFlags({
      commentCount,
      humanityVerified: Boolean(input.humanityVerified),
      gitcoinVerified: Boolean(input.gitcoinVerified),
      og69Verified: Boolean(input.og69Verified),
    });
  }

  const buf = new Uint8Array(REPUTATION_LEAF_V1_LEN);
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);

  // [0] version = 1
  view.setUint8(0, REPUTATION_LEAF_V1_VERSION);
  // [1..5] epoch_yyyymmdd (u32 LE)
  view.setUint32(1, input.epochYyyymmdd, true);
  // [5..37] wallet ([u8; 32])
  buf.set(walletBytes, 5);
  // [37..45] karma (i64 LE)
  view.setBigInt64(37, karma, true);
  // [45..53] reputation_micro_usdc (u64 LE)
  view.setBigUint64(45, reputationMicroUsdc, true);
  // [53..57] comment_count (u32 LE)
  view.setUint32(53, commentCount, true);
  // [57..61] upvotes_received (u32 LE)
  view.setUint32(57, upvotesReceived, true);
  // [61..65] downvotes_received (u32 LE)
  view.setUint32(61, downvotesReceived, true);
  // [65..69] streak_days (u32 LE)
  view.setUint32(65, streakDays, true);
  // [69] flags (u8)
  view.setUint8(69, flags);
  // [70..77] reserved ([u8; 7] = all 0) — already zero-initialized

  return buf;
}

/**
 * Decodes and strictly validates a 77-byte `REPUTATION_LEAF_V1` payload (Uint8Array or 154-char hex).
 * Mirrors Rust `decode_reputation_leaf_v1` validation rules 1:1.
 */
export function decodeReputationLeafV1(input: Uint8Array | string): ReputationLeafV1 {
  const bytes =
    typeof input === "string"
      ? hexToBytes(input, REPUTATION_LEAF_V1_LEN)
      : input;
  if (!(bytes instanceof Uint8Array) || bytes.length !== REPUTATION_LEAF_V1_LEN) {
    throw new Error(
      `Invalid REPUTATION_LEAF_V1 length: expected ${REPUTATION_LEAF_V1_LEN}, got ${bytes?.length ?? 0}`,
    );
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getUint8(0);
  if (version !== REPUTATION_LEAF_V1_VERSION) {
    throw new Error(`Unsupported REPUTATION_LEAF_V1 version: ${version}`);
  }

  const epochYyyymmdd = view.getUint32(1, true);
  if (!isValidEpochYyyymmdd(epochYyyymmdd)) {
    throw new Error(`Invalid Gregorian epochYyyymmdd: ${epochYyyymmdd}`);
  }

  const walletBytes = bytes.slice(5, 37);
  if (!isNonZeroBytes32(walletBytes)) {
    throw new Error("Reputation leaf wallet cannot be all zeros");
  }

  const karma = view.getBigInt64(37, true);
  const reputationMicroUsdc = view.getBigUint64(45, true);
  const commentCount = view.getUint32(53, true);
  const upvotesReceived = view.getUint32(57, true);
  const downvotesReceived = view.getUint32(61, true);
  const streakDays = view.getUint32(65, true);
  const flags = view.getUint8(69);

  // Reserved bytes [70..77] MUST all be zero
  for (let i = 70; i < REPUTATION_LEAF_V1_LEN; i++) {
    if (bytes[i] !== 0) {
      throw new Error(`Non-zero reserved byte at offset ${i}`);
    }
  }

  // Reject unknown flag bits
  if ((flags & ~VALID_REPUTATION_FLAGS_MASK) !== 0) {
    throw new Error(`Unknown flag bits set: 0x${flags.toString(16)}`);
  }

  const humanityVerified = (flags & FLAG_HUMANITY_VERIFIED) !== 0;
  const gitcoinVerified = (flags & FLAG_GITCOIN_VERIFIED) !== 0;
  const og69Verified = (flags & FLAG_OG69_VERIFIED) !== 0;
  const pohEligible = (flags & FLAG_POH_ELIGIBLE) !== 0;

  const expectedEligible = isReputationLeafPohEligible({
    commentCount,
    humanityVerified,
    gitcoinVerified,
  });
  if (pohEligible !== expectedEligible) {
    throw new Error("Inconsistent FLAG_POH_ELIGIBLE bit for leaf commentCount/PoH flags");
  }

  return {
    version: REPUTATION_LEAF_V1_VERSION,
    epochYyyymmdd,
    wallet: bytes32ToBase58(walletBytes),
    walletBytes,
    karma,
    reputationMicroUsdc,
    commentCount,
    upvotesReceived,
    downvotesReceived,
    streakDays,
    flags,
    humanityVerified,
    gitcoinVerified,
    og69Verified,
    pohEligible,
  };
}

/**
 * Exact mirror of Rust `compute_snapshot_share_weight(leaf, weighting_mode)`:
 * - Mode `0` (Top-30 Equal): returns `1`.
 * - Mode `1` (On-Chain Reputation Weighted):
 *   `karma_bonus = karma > 0 ? karma / 10 : 0`
 *   `usdc_bonus = reputationMicroUsdc / 1_000_000`
 *   `min(1 + karma_bonus + usdc_bonus, 10_000)`
 */
export function computeDeterministicSnapshotShareWeight(
  leaf: Pick<ReputationLeafV1, "karma" | "reputationMicroUsdc">,
  weightingMode: SnapshotWeightingMode,
): number {
  if (weightingMode === 0) {
    return 1;
  }
  if (weightingMode === 1) {
    const karmaBonus = leaf.karma > BigInt(0) ? leaf.karma / BigInt(10) : BigInt(0);
    const usdcBonus =
      leaf.reputationMicroUsdc > BigInt(0)
        ? leaf.reputationMicroUsdc / BigInt(1_000_000)
        : BigInt(0);
    const total = BigInt(1) + karmaBonus + usdcBonus;
    const cap = BigInt(MAX_SNAPSHOT_SHARE_WEIGHT);
    return Number(total > cap ? cap : total);
  }
  throw new Error(`Invalid snapshot weightingMode: ${String(weightingMode)}`);
}

async function sha256Async(bytes: Uint8Array): Promise<Uint8Array> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error("WebCrypto subtle.digest is unavailable in this environment");
  }
  // Copy into a fresh ArrayBuffer-backed Uint8Array for strict BufferSource compatibility.
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await subtle.digest("SHA-256", copy);
  return new Uint8Array(digest);
}

/** RFC-6962 domain-separated leaf hash via WebCrypto: `SHA-256(0x00 || leafBytes)`. */
export async function rfc6962LeafHashAsync(leafBytes: Uint8Array): Promise<Uint8Array> {
  const payload = new Uint8Array(1 + leafBytes.byteLength);
  payload[0] = 0x00;
  payload.set(leafBytes, 1);
  return sha256Async(payload);
}

/** RFC-6962 domain-separated internal node hash via WebCrypto: `SHA-256(0x01 || left32 || right32)`. */
export async function rfc6962NodeHashAsync(
  left32: Uint8Array,
  right32: Uint8Array,
): Promise<Uint8Array> {
  if (left32.byteLength !== 32 || right32.byteLength !== 32) {
    throw new Error("Expected 32-byte Merkle node inputs");
  }
  const payload = new Uint8Array(65);
  payload[0] = 0x01;
  payload.set(left32, 1);
  payload.set(right32, 33);
  return sha256Async(payload);
}

function constantTimeEqual32(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== 32 || b.length !== 32) return false;
  let diff = 0;
  for (let i = 0; i < 32; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

/**
 * Computes the exact RFC-6962 bottom-up Merkle tree depth (`ceil(log2(leafCount))`)
 * produced by `buildRfc6962MerkleTree` for a non-empty snapshot of `leafCount` leaves (M-V4-36).
 */
export function expectedMerkleDepth(leafCount: number): number {
  if (!Number.isInteger(leafCount) || leafCount <= 0 || leafCount > U32_MAX) {
    throw new Error(`Invalid leafCount: ${leafCount}`);
  }
  let depth = 0;
  let width = leafCount;
  while (width > 1) {
    width = Math.ceil(width / 2);
    depth += 1;
  }
  return depth;
}

/**
 * Verifies a 77-byte `REPUTATION_LEAF_V1` leaf and its RFC-6962 Merkle proof against
 * `expectedRootHex` using WebCrypto (`globalThis.crypto.subtle`), working identically
 * in browsers and Node.js 20+. When `leafCount` is supplied, enforces exact tree depth
 * `expectedMerkleDepth(leafCount)` and `leafIndex < leafCount` (M-V4-36).
 */
export async function verifyReputationLeafProofAsync(
  leafHex: string,
  leafIndex: number,
  merkleProof: readonly string[],
  expectedRootHex: string,
  leafCount?: number,
): Promise<ReputationLeafProofVerificationResult> {
  let leafBytes: Uint8Array;
  let decoded: ReputationLeafV1;
  try {
    leafBytes = hexToBytes(leafHex, REPUTATION_LEAF_V1_LEN);
    decoded = decodeReputationLeafV1(leafBytes);
  } catch (err) {
    return {
      valid: false,
      leafHashHex: "",
      decoded: null,
      reason: err instanceof Error ? err.message : "Invalid leaf encoding",
    };
  }

  let leafHashBytes: Uint8Array;
  let leafHashHex: string;
  try {
    leafHashBytes = await rfc6962LeafHashAsync(leafBytes);
    leafHashHex = bytesToHex(leafHashBytes);
  } catch (err) {
    return {
      valid: false,
      leafHashHex: "",
      decoded,
      reason: err instanceof Error ? err.message : "Failed to hash leaf",
    };
  }

  let expectedRootBytes: Uint8Array;
  try {
    expectedRootBytes = hexToBytes(expectedRootHex, 32);
  } catch {
    return {
      valid: false,
      leafHashHex,
      decoded,
      reason: "Invalid expectedRootHex (must be 32 bytes / 64 hex chars)",
    };
  }

  if (!Number.isInteger(leafIndex) || leafIndex < 0 || leafIndex > U32_MAX) {
    return {
      valid: false,
      leafHashHex,
      decoded,
      reason: "Invalid leafIndex",
    };
  }

  if (!Array.isArray(merkleProof) || merkleProof.length > MAX_SNAPSHOT_MERKLE_DEPTH) {
    return {
      valid: false,
      leafHashHex,
      decoded,
      reason: `Merkle proof exceeds max depth (${MAX_SNAPSHOT_MERKLE_DEPTH})`,
    };
  }

  if (leafCount !== undefined) {
    if (!Number.isInteger(leafCount) || leafCount <= 0 || leafCount > U32_MAX) {
      return {
        valid: false,
        leafHashHex,
        decoded,
        reason: "Invalid leafCount",
      };
    }
    if (leafIndex >= leafCount) {
      return {
        valid: false,
        leafHashHex,
        decoded,
        reason: `leafIndex ${leafIndex} out of bounds for leafCount ${leafCount}`,
      };
    }
    const requiredDepth = expectedMerkleDepth(leafCount);
    if (merkleProof.length !== requiredDepth) {
      return {
        valid: false,
        leafHashHex,
        decoded,
        reason: `Merkle proof depth ${merkleProof.length} does not match expected depth ${requiredDepth} for leafCount ${leafCount}`,
      };
    }
  }

  let acc = leafHashBytes;
  let idx = leafIndex;
  for (let i = 0; i < merkleProof.length; i++) {
    let sibling: Uint8Array;
    try {
      sibling = hexToBytes(merkleProof[i], 32);
    } catch {
      return {
        valid: false,
        leafHashHex,
        decoded,
        reason: `Invalid sibling hash at proof index ${i}`,
      };
    }
    acc =
      (idx & 1) === 0
        ? await rfc6962NodeHashAsync(acc, sibling)
        : await rfc6962NodeHashAsync(sibling, acc);
    idx = Math.floor(idx / 2);
  }

  if (idx !== 0) {
    return {
      valid: false,
      leafHashHex,
      decoded,
      reason: "leafIndex out of range for proof depth",
    };
  }

  if (!constantTimeEqual32(acc, expectedRootBytes)) {
    return {
      valid: false,
      leafHashHex,
      decoded,
      reason: "Computed Merkle root does not match expectedRootHex",
    };
  }

  return {
    valid: true,
    leafHashHex,
    decoded,
  };
}

/**
 * Verifies an RFC-6962 reputation Merkle inclusion proof while strictly enforcing
 * `expectedMerkleDepth(leafCount)` (M-V4-36).
 */
export async function verifyReputationMerkleProof(params: {
  leafHex: string;
  leafIndex: number;
  leafCount: number;
  merkleProof: readonly string[];
  expectedRootHex: string;
}): Promise<ReputationLeafProofVerificationResult> {
  return verifyReputationLeafProofAsync(
    params.leafHex,
    params.leafIndex,
    params.merkleProof,
    params.expectedRootHex,
    params.leafCount,
  );
}
