import { createHash } from "node:crypto";
import { prisma } from "@/lib/prisma";
import { MAX_COMMENT_JSON_BYTES, type CanonicalCommentV1 } from "./constants";
import { cidHashFromCid, canonicalJson } from "./canonical-comment";
import { verifyCommentSignature } from "./signature";
import { sha256Hex } from "./target";

const VALID_GATEWAY_CID_RE = /^(Qm[1-9A-HJ-NP-Za-km-z]{44}|b[a-z2-7]{58,})$/;

/** CIDv1-like identifier: `bafy` + base32(sha256(json)) for MVP indexer pinning. */
export function computeSyntheticCid(json: string): string {
  const digest = createHash("sha256").update(json, "utf8").digest("hex");
  return `bafy${digest.slice(0, 59)}`;
}

/** Synthetic CIDs are indexer-local and never resolve on public gateways. */
export function isSyntheticCid(cid: string): boolean {
  return cid.startsWith("bafy") && cid.length >= 60 && /^bafy[a-f0-9]+$/.test(cid);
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

async function fetchJsonFromGateways(cid: string): Promise<string | null> {
  if (isSyntheticCid(cid) || !VALID_GATEWAY_CID_RE.test(cid)) return null;
  for (const urlFor of IPFS_GATEWAYS) {
    try {
      const res = await fetch(urlFor(cid), {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(12_000),
      });
      if (!res.ok) continue;
      const text = await readResponseTextWithLimit(res, MAX_COMMENT_JSON_BYTES);
      if (text && text.trim()) return text;
    } catch {
      /* try next gateway */
    }
  }
  return null;
}

export async function pinCommentObject(comment: CanonicalCommentV1): Promise<{
  cid: string;
  cidHash: string;
  uri: string;
}> {
  const json = canonicalJson(comment);
  return pinJsonString(json, "comment-protocol-comment.v1");
}

export async function pinJsonObject(
  name: string,
  object: unknown,
): Promise<{ cid: string; cidHash: string; uri: string }> {
  const json = JSON.stringify(object);
  return pinJsonString(json, name);
}

async function pinJsonString(
  json: string,
  pinataName: string,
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

  await prisma.protocolIpfsBlob.upsert({
    where: { cid },
    create: { cid, cidHash, json },
    update: { cidHash, json },
  });

  return { cid, cidHash, uri: `ipfs://${cid}` };
}

export type IpfsCommentFetchResult =
  | { status: "ok"; data: CanonicalCommentV1 }
  | { status: "not_found" }
  | { status: "transient_error" };

/**
 * Fetches a signed comment JSON by CID, distinguishing permanent 400/404/410 or
 * malformed/invalid-signature payloads (`not_found`) from retryable gateway errors
 * (`transient_error`) so force-include scans never stall on bogus CIDs (H-12).
 */
export async function fetchCommentObjectByCidDetailed(
  cid: string,
): Promise<IpfsCommentFetchResult> {
  const row = await prisma.protocolIpfsBlob.findUnique({ where: { cid } });
  if (row) {
    try {
      return { status: "ok", data: JSON.parse(row.json) as CanonicalCommentV1 };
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
      const res = await fetch(urlFor(cid), {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(12_000),
      });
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
        return { status: "not_found" };
      }
      let parsed: CanonicalCommentV1;
      try {
        parsed = JSON.parse(text) as CanonicalCommentV1;
      } catch {
        return { status: "not_found" };
      }
      if (
        !parsed ||
        typeof parsed !== "object" ||
        typeof parsed.author !== "string" ||
        typeof parsed.signature !== "string" ||
        !verifyCommentSignature(parsed)
      ) {
        return { status: "not_found" };
      }
      await prisma.protocolIpfsBlob.upsert({
        where: { cid },
        create: { cid, cidHash: cidHashFromCid(cid), json: text },
        update: { cidHash: cidHashFromCid(cid), json: text },
      });
      return { status: "ok", data: parsed };
    } catch {
      sawTransient = true;
    }
  }

  return sawTransient ? { status: "transient_error" } : { status: "not_found" };
}

export async function fetchCommentObjectByCid(cid: string): Promise<CanonicalCommentV1 | null> {
  const row = await prisma.protocolIpfsBlob.findUnique({ where: { cid } });
  if (row) {
    try {
      return JSON.parse(row.json) as CanonicalCommentV1;
    } catch {
      return null;
    }
  }

  const gatewayJson = await fetchJsonFromGateways(cid);
  if (gatewayJson) {
    try {
      const parsed = JSON.parse(gatewayJson) as CanonicalCommentV1;
      if (
        !parsed ||
        typeof parsed !== "object" ||
        typeof parsed.author !== "string" ||
        typeof parsed.signature !== "string" ||
        !verifyCommentSignature(parsed)
      ) {
        return null;
      }
      await prisma.protocolIpfsBlob.upsert({
        where: { cid },
        create: { cid, cidHash: cidHashFromCid(cid), json: gatewayJson },
        update: { cidHash: cidHashFromCid(cid), json: gatewayJson },
      });
      return parsed;
    } catch {
      return null;
    }
  }

  return null;
}

export function verifyCidHash(cid: string, expectedHash: string): boolean {
  return sha256Hex(cid) === expectedHash;
}
