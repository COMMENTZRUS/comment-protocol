import { createHash } from "node:crypto";
import { prisma } from "@/lib/prisma";
import { fetchWithSafeGatewayRedirects } from "./arweave";
import {
  MAX_COMMENT_JSON_BYTES,
  type BodyFormat,
  type CanonicalCommentV1,
  type CommentTargetType,
} from "./constants";
import { cidHashFromCid, canonicalJson } from "./canonical-comment";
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
};

/**
 * Reconstructs the exact canonical signed `CanonicalCommentV1` payload from a
 * `ProtocolComment` row (preserving `signedCreatedAt` verbatim so Ed25519 signatures
 * verify byte-for-byte without requiring per-comment `ProtocolIpfsBlob` rows).
 */
export function reconstructCanonicalComment(
  row: CanonicalCommentRowLike,
): CanonicalCommentV1 {
  return {
    protocol: "comment-protocol",
    schema: "comment.v1",
    author: row.authorWallet,
    target: {
      type: row.targetType as CommentTargetType,
      id: row.targetId,
    },
    target_hash: row.targetHash,
    parent: row.parentId ?? null,
    body: row.body,
    body_format: (row.bodyFormat as BodyFormat) || "plain_text",
    created_at: row.signedCreatedAt ?? row.createdAt.toISOString(),
    nonce: row.nonce,
    client: row.client,
    signature: row.signature,
    ...(row.commentKind && row.commentKind !== "human"
      ? { comment_kind: row.commentKind as "human" | "agent" }
      : {}),
    ...(row.agentDid ? { agent_did: row.agentDid } : {}),
  };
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

async function pinWithPinata(json: string, pinataName: string): Promise<string | null> {
  const jwt = process.env.IPFS_PINATA_JWT?.trim();
  if (!jwt) return null;
  try {
    const res = await fetch("https://api.pinata.cloud/pinning/pinJSONToIPFS", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${jwt}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        pinataContent: JSON.parse(json) as unknown,
        pinataMetadata: { name: pinataName },
      }),
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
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
  opts?: { localOnly?: boolean },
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
  });
}

export async function pinJsonObject(
  name: string,
  object: unknown,
): Promise<{ cid: string; cidHash: string; uri: string }> {
  const json = JSON.stringify(object);
  // H-V4-30: Skip dual-writing large manifests/snapshots/proofs/receipts to Neon `ProtocolIpfsBlob`
  // in production whenever external Pinata pinning succeeded.
  return pinJsonString(json, name, { skipDbDualWriteOnExternal: true });
}

/** Async batch-level pinning helper for `committer.ts` (1 Pinata request per batch). */
export const pinBatchBundle = pinJsonObject;
export const pinJSONToIPFS = pinJsonObject;

async function pinJsonString(
  json: string,
  pinataName: string,
  opts?: { skipDbDualWriteOnExternal?: boolean },
): Promise<{ cid: string; cidHash: string; uri: string }> {
  const externalCid = await pinWithPinata(json, pinataName);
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
