import { createHash } from "node:crypto";
import { prisma } from "@/lib/prisma";
import type { CanonicalCommentV1 } from "./constants";
import { cidHashFromCid, canonicalJson } from "./canonical-comment";
import { sha256Hex } from "./target";

/** CIDv1-like identifier: `bafy` + base32(sha256(json)) for MVP indexer pinning. */
export function computeSyntheticCid(json: string): string {
  const digest = createHash("sha256").update(json, "utf8").digest("hex");
  return `bafy${digest.slice(0, 59)}`;
}

async function pinWithPinata(json: string): Promise<string | null> {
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
        pinataMetadata: { name: "comment-protocol-comment.v1" },
      }),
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

export async function pinCommentObject(comment: CanonicalCommentV1): Promise<{
  cid: string;
  cidHash: string;
  uri: string;
}> {
  const json = canonicalJson(comment);
  const externalCid = await pinWithPinata(json);
  const allowSynthetic =
    process.env.PROTOCOL_IPFS_SYNTHETIC_FALLBACK === "true" ||
    process.env.PROTOCOL_IPFS_SYNTHETIC_FALLBACK === "1";
  const isProd = process.env.NODE_ENV === "production";
  if (isProd && !externalCid && !allowSynthetic) {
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

export async function fetchCommentObjectByCid(cid: string): Promise<CanonicalCommentV1 | null> {
  const row = await prisma.protocolIpfsBlob.findUnique({ where: { cid } });
  if (!row) return null;
  try {
    return JSON.parse(row.json) as CanonicalCommentV1;
  } catch {
    return null;
  }
}

export function verifyCidHash(cid: string, expectedHash: string): boolean {
  return sha256Hex(cid) === expectedHash;
}
