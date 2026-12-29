import { createHash } from "node:crypto";
import { prisma } from "@/lib/prisma";
import { fetchWithSafeGatewayRedirects } from "./arweave";
import {
  MAX_COMMENT_JSON_BYTES,
  type BodyFormat,
  type CanonicalCommentV1,
  type CommentTargetType,
} from "./constants";
import {
  cidHashFromCid,
  canonicalJson,
  computeContentAddressedCommentId,
  isContentAddressedCommentId,
} from "./canonical-comment";
import { verifyCommentSignature } from "./signature";
import { sha256Hex } from "./target";

const VALID_GATEWAY_CID_RE = /^(Qm[1-9A-HJ-NP-Za-km-z]{44}|b[a-z2-7]{58,})$/;

const ALLOWED_IPFS_GATEWAY_HOSTS = [
  "gateway.pinata.cloud",
  "mypinata.cloud",
  "ipfs.io",
  "dweb.link",
  "cloudflare-ipfs.com",
  "w3s.link",
] as const;

const LOCAL_COMMENT_CID_PREFIX = "cpv1_";
const LOCAL_COMMENT_CID_RE = /^cpv1_[a-f0-9]{64}$/;
const FORBIDDEN_EXTRA_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const STANDARD_COMMENT_KEYS = new Set([
  "protocol",
  "schema",
  "author",
  "target",
  "target_hash",
  "parent",
  "body",
  "body_format",
  "created_at",
  "nonce",
  "client",
  "signature",
  "comment_kind",
  "agent_did",
]);

export const PINATA_RAW_FILE_THRESHOLD_BYTES = 512 * 1024;
export const PINATA_DEFAULT_TIMEOUT_MS = 10_000;
export const PINATA_LARGE_UPLOAD_TIMEOUT_MS = 90_000;

export type PinJsonOptions = {
  label?: string;
  timeoutMs?: number;
  rawFileUpload?: boolean;
};

/** CIDv1-like identifier: `bafy` + base32(sha256(json)) for MVP indexer pinning. */
export function computeSyntheticCid(json: string): string {
  const digest = createHash("sha256").update(json, "utf8").digest("hex");
  return `bafy${digest.slice(0, 59)}`;
}

/** Deterministic local comment CID (`cpv1_<sha256>`) computed synchronously without Pinata HTTP. */
export function isLocalCommentCid(cid: string): boolean {
  return LOCAL_COMMENT_CID_RE.test(cid);
}

/** Synthetic/local CIDs are indexer-local and never resolve individually on public IPFS gateways. */
export function isSyntheticCid(cid: string): boolean {
  return (
    isLocalCommentCid(cid) ||
    (cid.startsWith("bafy") && cid.length >= 60 && /^bafy[a-f0-9]+$/.test(cid))
  );
}

/** Returns true iff `cid` is a real public IPFS CID (non-local, non-synthetic) accepted by gateways. */
export function isValidGatewayCid(cid: string): boolean {
  return VALID_GATEWAY_CID_RE.test(cid) && !isSyntheticCid(cid);
}

/**
 * Pure-local helper that computes a deterministic synthetic comment CID (`cpv1_<sha256>`)
 * and `cidHash` in <1ms with ZERO Pinata HTTP calls and ZERO `ProtocolIpfsBlob` writes.
 * Batch-level IPFS + Arweave pinning runs asynchronously in `committer.ts`.
 */
export function computeLocalCommentCid(comment: CanonicalCommentV1): {
  cid: string;
  cidHash: string;
  uri: string;
} {
  const json = canonicalJson(comment);
  const digest = createHash("sha256").update(json, "utf8").digest("hex");
  const cid = `${LOCAL_COMMENT_CID_PREFIX}${digest}`;
  const cidHash = cidHashFromCid(cid);
  return { cid, cidHash, uri: `ipfs://${cid}` };
}

export type CanonicalCommentExtras = {
  __omitParent?: boolean;
  __omitBodyFormat?: boolean;
  __rawBodyFormat?: unknown;
  __hasCommentKind?: boolean;
  __rawCommentKind?: unknown;
  __hasAgentDid?: boolean;
  __rawAgentDid?: unknown;
  __targetExtra?: Record<string, unknown>;
  __extra?: Record<string, unknown>;
};

/**
 * Extracts only non-standard/omitted/raw canonical metadata needed to losslessly
 * reconstruct the exact signed `comment.v1` object for batch manifests and `/proof`
 * without storing duplicate copies of `body`, `author`, `signature`, etc.
 * Returns `null` for standard canonical comments (zero extra DB bytes).
 */
export function extractCanonicalExtras(
  comment: CanonicalCommentV1 | Record<string, unknown>,
): CanonicalCommentExtras | null {
  if (!comment || typeof comment !== "object" || Array.isArray(comment)) {
    return null;
  }
  const obj = comment as Record<string, unknown>;
  const extras: CanonicalCommentExtras = {};
  let hasAny = false;

  if (!Object.hasOwn(obj, "parent")) {
    extras.__omitParent = true;
    hasAny = true;
  }
  if (!Object.hasOwn(obj, "body_format")) {
    extras.__omitBodyFormat = true;
    hasAny = true;
  } else if (!obj.body_format) {
    extras.__rawBodyFormat = obj.body_format;
    hasAny = true;
  }

  if (Object.hasOwn(obj, "comment_kind") && obj.comment_kind !== undefined) {
    // Standard DB reconstruction only emits `comment_kind` when `commentKind !== "human"`.
    // Preserve explicit `"human"` or any falsy/non-agent value losslessly.
    if (obj.comment_kind !== "agent") {
      extras.__hasCommentKind = true;
      extras.__rawCommentKind = obj.comment_kind;
      hasAny = true;
    }
  }

  if (Object.hasOwn(obj, "agent_did") && obj.agent_did !== undefined) {
    // Standard DB column `agentDid` is trimmed and only populated when `comment_kind === "agent"`.
    const rawDid = obj.agent_did;
    const storedAsColumn =
      obj.comment_kind === "agent" &&
      typeof rawDid === "string" &&
      rawDid.length > 0 &&
      rawDid === rawDid.trim();
    if (!storedAsColumn) {
      extras.__hasAgentDid = true;
      extras.__rawAgentDid = rawDid;
      hasAny = true;
    }
  }

  if (obj.target && typeof obj.target === "object" && !Array.isArray(obj.target)) {
    for (const [k, v] of Object.entries(obj.target as Record<string, unknown>)) {
      if (k !== "type" && k !== "id" && !FORBIDDEN_EXTRA_KEYS.has(k) && v !== undefined) {
        if (!extras.__targetExtra) extras.__targetExtra = {};
        extras.__targetExtra[k] = v;
        hasAny = true;
      }
    }
  }

  for (const key of Object.keys(obj)) {
    if (
      !STANDARD_COMMENT_KEYS.has(key) &&
      !FORBIDDEN_EXTRA_KEYS.has(key) &&
      obj[key] !== undefined
    ) {
      if (!extras.__extra) extras.__extra = {};
      extras.__extra[key] = obj[key];
      hasAny = true;
    }
  }

  return hasAny ? extras : null;
}

export function serializeCanonicalExtras(
  comment: CanonicalCommentV1 | Record<string, unknown>,
): string | null {
  const extras = extractCanonicalExtras(comment);
  return extras ? JSON.stringify(extras) : null;
}

export type CanonicalCommentRowLike = {
  authorWallet: string;
  targetType: string;
  targetId: string;
  targetHash: string;
  parentId: string | null;
  body: string;
  bodyFormat: string;
  signedCreatedAt?: string | null;
  createdAt: Date;
  nonce: string;
  client: string;
  signature: string;
  commentKind?: string | null;
  agentDid?: string | null;
  canonicalExtrasJson?: string | null;
};

function parseCanonicalExtras(raw: string | null | undefined): CanonicalCommentExtras | null {
  if (typeof raw !== "string" || raw.length === 0) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as CanonicalCommentExtras;
    }
  } catch {
    /* ignore malformed extras JSON */
  }
  return null;
}

/**
 * Reconstructs the exact canonical signed `CanonicalCommentV1` payload from a
 * `ProtocolComment` row (preserving `signedCreatedAt` and any `canonicalExtrasJson`
 * fields verbatim so content-addressed IDs, `cpv1_` CIDs, and Ed25519 signatures
 * verify byte-for-byte without requiring per-comment `ProtocolIpfsBlob` rows).
 */
export function reconstructCanonicalComment(
  row: CanonicalCommentRowLike,
): CanonicalCommentV1 {
  const extras = parseCanonicalExtras(row.canonicalExtrasJson);
  const target: Record<string, unknown> = {
    type: row.targetType as CommentTargetType,
    id: row.targetId,
  };
  if (extras?.__targetExtra && typeof extras.__targetExtra === "object") {
    for (const [k, v] of Object.entries(extras.__targetExtra)) {
      if (k !== "type" && k !== "id" && !FORBIDDEN_EXTRA_KEYS.has(k) && v !== undefined) {
        target[k] = v;
      }
    }
  }

  const obj: Record<string, unknown> = {
    protocol: "comment-protocol",
    schema: "comment.v1",
    author: row.authorWallet,
    target,
    target_hash: row.targetHash,
    body: row.body,
    created_at: row.signedCreatedAt ?? row.createdAt.toISOString(),
    nonce: row.nonce,
    client: row.client,
    signature: row.signature,
  };

  if (!extras?.__omitParent) {
    obj.parent = row.parentId ?? null;
  }

  if (!extras?.__omitBodyFormat) {
    if (extras && Object.hasOwn(extras, "__rawBodyFormat")) {
      obj.body_format = extras.__rawBodyFormat;
    } else {
      obj.body_format = (row.bodyFormat as BodyFormat) || "plain_text";
    }
  }

  if (extras?.__hasCommentKind) {
    obj.comment_kind = Object.hasOwn(extras, "__rawCommentKind")
      ? extras.__rawCommentKind
      : row.commentKind || "human";
  } else if (row.commentKind && row.commentKind !== "human") {
    obj.comment_kind = row.commentKind as "human" | "agent";
  }

  if (extras?.__hasAgentDid) {
    obj.agent_did = Object.hasOwn(extras, "__rawAgentDid")
      ? extras.__rawAgentDid
      : row.agentDid ?? null;
  } else if (row.agentDid) {
    obj.agent_did = row.agentDid;
  }

  if (extras?.__extra && typeof extras.__extra === "object") {
    for (const [k, v] of Object.entries(extras.__extra)) {
      if (!FORBIDDEN_EXTRA_KEYS.has(k) && v !== undefined) {
        obj[k] = v;
      }
    }
  }

  return obj as unknown as CanonicalCommentV1;
}

/**
 * Verifies that a reconstructed or fetched `CanonicalCommentV1` matches the stored
 * content-addressed `rowId` (when 64-hex) and local `cpv1_` CID hash binding.
 */
export function verifyCanonicalCommentIdentity(
  rowId: string,
  rowCid: string | null | undefined,
  comment: CanonicalCommentV1,
): boolean {
  const computedId = computeContentAddressedCommentId(comment);
  if (isContentAddressedCommentId(rowId) && computedId !== rowId) {
    return false;
  }
  if (rowCid && isLocalCommentCid(rowCid) && rowCid !== `${LOCAL_COMMENT_CID_PREFIX}${computedId}`) {
    return false;
  }
  return true;
}

const IPFS_GATEWAYS = [
  (cid: string) => `https://gateway.pinata.cloud/ipfs/${cid}`,
  (cid: string) => `https://ipfs.io/ipfs/${cid}`,
];

async function readResponseTextWithLimit(res: Response, maxBytes: number): Promise<string | null> {
  const contentLengthHeader = res.headers.get("content-length");
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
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

async function pinWithPinata(
  json: string,
  pinataName: string,
  opts?: { timeoutMs?: number; rawFileUpload?: boolean },
): Promise<string | null> {
  const jwt = process.env.IPFS_PINATA_JWT?.trim();
  if (!jwt) return null;
  const byteLength = Buffer.byteLength(json, "utf8");
  const useRawFileUpload =
    Boolean(opts?.rawFileUpload) || byteLength > PINATA_RAW_FILE_THRESHOLD_BYTES;
  const timeoutMs =
    typeof opts?.timeoutMs === "number" && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? Math.trunc(opts.timeoutMs)
      : useRawFileUpload
        ? PINATA_LARGE_UPLOAD_TIMEOUT_MS
        : PINATA_DEFAULT_TIMEOUT_MS;

  try {
    let res: Response;
    if (useRawFileUpload) {
      const formData = new FormData();
      const fileName = pinataName.endsWith(".json") ? pinataName : `${pinataName}.json`;
      formData.append("file", new Blob([json], { type: "application/json" }), fileName);
      formData.append("pinataMetadata", JSON.stringify({ name: pinataName }));
      res = await fetch("https://api.pinata.cloud/pinning/pinFileToIPFS", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${jwt}`,
        },
        body: formData,
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } else {
      // Embed pre-serialized `json` directly to avoid `JSON.parse` + `JSON.stringify` triple allocation.
      const envelope = `{"pinataContent":${json},"pinataMetadata":${JSON.stringify({ name: pinataName })}}`;
      res = await fetch("https://api.pinata.cloud/pinning/pinJSONToIPFS", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${jwt}`,
          "Content-Type": "application/json",
        },
        body: envelope,
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
    }
    if (!res.ok) {
      console.warn("[ipfs] Pinata pin failed:", res.status, await res.text().catch(() => ""));
      return null;
    }
    const data = (await res.json()) as { IpfsHash?: string };
    return typeof data.IpfsHash === "string" ? data.IpfsHash : null;
  } catch (err) {
    console.warn("[ipfs] Pinata request error:", err);
    return null;
  }
}

export async function pinCommentObject(
  comment: CanonicalCommentV1,
  opts?: { localOnly?: boolean; timeoutMs?: number },
): Promise<{
  cid: string;
  cidHash: string;
  uri: string;
}> {
  if (opts?.localOnly) {
    return computeLocalCommentCid(comment);
  }
  const json = canonicalJson(comment);
  return pinJsonString(json, "comment-protocol-comment.v1", {
    skipDbDualWriteOnExternal: true,
    timeoutMs: opts?.timeoutMs,
  });
}

export async function pinJsonObject(
  name: string,
  object: unknown,
  opts?: PinJsonOptions,
): Promise<{ cid: string; cidHash: string; uri: string }> {
  const json = JSON.stringify(object);
  const pinataName = opts?.label?.trim() || name;
  // H-V4-30: Skip dual-writing large manifests/snapshots/proofs/receipts to Neon `ProtocolIpfsBlob`
  // in production whenever external Pinata pinning succeeded.
  return pinJsonString(json, pinataName, {
    skipDbDualWriteOnExternal: true,
    timeoutMs: opts?.timeoutMs,
    rawFileUpload: opts?.rawFileUpload,
  });
}

/** Async batch-level pinning helper for `committer.ts` (1 Pinata request per batch). */
export const pinBatchBundle = pinJsonObject;
export const pinJSONToIPFS = pinJsonObject;

async function pinJsonString(
  json: string,
  pinataName: string,
  opts?: { skipDbDualWriteOnExternal?: boolean; timeoutMs?: number; rawFileUpload?: boolean },
): Promise<{ cid: string; cidHash: string; uri: string }> {
  const externalCid = await pinWithPinata(json, pinataName, {
    timeoutMs: opts?.timeoutMs,
    rawFileUpload: opts?.rawFileUpload,
  });
  const allowSynthetic =
    process.env.PROTOCOL_IPFS_SYNTHETIC_FALLBACK === "true" ||
    process.env.PROTOCOL_IPFS_SYNTHETIC_FALLBACK === "1";
  const isProd = process.env.NODE_ENV === "production";
  const hasPinata = Boolean(process.env.IPFS_PINATA_JWT?.trim());
  if (isProd && !externalCid && !allowSynthetic && hasPinata) {
    throw new Error(
      "IPFS pinning failed (Pinata JWT set but pin rejected; check quota or payload)",
    );
  }
  if (isProd && !externalCid && !allowSynthetic && !hasPinata) {
    throw new Error(
      "IPFS pinning required in production (set IPFS_PINATA_JWT or PROTOCOL_IPFS_SYNTHETIC_FALLBACK=true)",
    );
  }
  const cid = externalCid ?? computeSyntheticCid(json);
  const cidHash = cidHashFromCid(cid);

  const shouldSkipBlobDualWrite =
    isProd && Boolean(externalCid) && Boolean(opts?.skipDbDualWriteOnExternal);

  if (!shouldSkipBlobDualWrite) {
    await prisma.protocolIpfsBlob.upsert({
      where: { cid },
      create: { cid, cidHash, json },
      update: { cidHash, json },
    });
  }

  return { cid, cidHash, uri: `ipfs://${cid}` };
}

export type IpfsCommentFetchResult =
  | { status: "ok"; data: CanonicalCommentV1 }
  | { status: "not_found" }
  | { status: "transient_error" };

/**
 * Fetches a signed comment JSON by CID, enforcing allowlisted HTTPS redirects (`<= 2` hops,
 * blocking private/loopback/link-local IPs), strict `parseCanonicalComment` + Ed25519
 * verification BEFORE caching, and failover across gateways on HTML/non-JSON 200 responses
 * (H-V4-15).
 */
export async function fetchCommentObjectByCidDetailed(
  cid: string,
): Promise<IpfsCommentFetchResult> {
  if (isLocalCommentCid(cid)) {
    return { status: "not_found" };
  }

  const { parseCanonicalComment } = await import("./service");

  const row = await prisma.protocolIpfsBlob.findUnique({ where: { cid } });
  if (row) {
    try {
      const parsed = parseCanonicalComment(JSON.parse(row.json) as unknown);
      if (parsed && verifyCommentSignature(parsed)) {
        return { status: "ok", data: parsed };
      }
      return { status: "not_found" };
    } catch {
      return { status: "not_found" };
    }
  }

  if (isSyntheticCid(cid) || !VALID_GATEWAY_CID_RE.test(cid)) {
    return { status: "not_found" };
  }

  let sawTransient = false;
  for (const urlFor of IPFS_GATEWAYS) {
    try {
      const res = await fetchWithSafeGatewayRedirects(urlFor(cid), {
        allowedHostSuffixes: ALLOWED_IPFS_GATEWAY_HOSTS,
        headers: { Accept: "application/json" },
        maxHops: 2,
        timeoutMs: 12_000,
      });
      if (!res) {
        sawTransient = true;
        continue;
      }
      if (res.status === 400 || res.status === 404 || res.status === 410) {
        await res.body?.cancel().catch(() => {});
        continue;
      }
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        sawTransient = true;
        continue;
      }
      const text = await readResponseTextWithLimit(res, MAX_COMMENT_JSON_BYTES);
      if (!text || !text.trim()) {
        // H-V4-15: Gateway returned empty/truncated 200 — fail over to remaining gateways.
        sawTransient = true;
        continue;
      }
      let rawParsed: unknown;
      try {
        rawParsed = JSON.parse(text);
      } catch {
        // H-V4-15: Gateway returned HTML interstitial / non-JSON 200 — try remaining gateways!
        sawTransient = true;
        continue;
      }
      const canonical = parseCanonicalComment(rawParsed);
      if (!canonical || !verifyCommentSignature(canonical)) {
        return { status: "not_found" };
      }
      const canonicalStr = canonicalJson(canonical);
      await prisma.protocolIpfsBlob.upsert({
        where: { cid },
        create: { cid, cidHash: cidHashFromCid(cid), json: canonicalStr },
        update: { cidHash: cidHashFromCid(cid), json: canonicalStr },
      });
      return { status: "ok", data: canonical };
    } catch {
      sawTransient = true;
    }
  }

  return sawTransient ? { status: "transient_error" } : { status: "not_found" };
}

export async function fetchCommentObjectByCid(cid: string): Promise<CanonicalCommentV1 | null> {
  const res = await fetchCommentObjectByCidDetailed(cid);
  return res.status === "ok" ? res.data : null;
}

export function verifyCidHash(cid: string, expectedHash: string): boolean {
  return sha256Hex(cid) === expectedHash;
}
