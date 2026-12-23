import { createPrivateKey, sign } from "node:crypto";
import { Keypair } from "@solana/web3.js";
import {
  ARDRIVE_TURBO_ENDPOINTS,
  ARWEAVE_GATEWAY_BASE,
  arweaveTxUrl as daArweaveTxUrl,
  buildAns104SigningPayload,
  fetchJsonFromArweave as daFetchJsonFromArweave,
  isValidArweaveTxId,
  parseSolanaEd25519Keypair,
  serializeAns104Tags,
  serializeSignedAns104DataItem,
  uploadAns104ToTurbo,
  type Ans104Signer,
  type Ans104Tag,
} from "@ftdp/da-anchor";

const MAX_ARWEAVE_FETCH_BYTES = 512_000;
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

export type ArweaveTag = Ans104Tag;

export type ArweaveUploadResult = {
  arweaveTxId: string;
  url: string;
  byteLength: number;
};

export { isValidArweaveTxId, serializeAns104Tags };

export function getArweaveGatewayUrl(): string {
  const raw = (process.env.ARWEAVE_GATEWAY_URL || ARWEAVE_GATEWAY_BASE)
    .trim()
    .replace(/\/+$/, "");
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.toString().replace(/\/+$/, "");
    }
  } catch {
    /* fallback */
  }
  return ARWEAVE_GATEWAY_BASE;
}

export function arweaveTxUrl(txId: string): string {
  return daArweaveTxUrl(txId, getArweaveGatewayUrl());
}

function getArweaveUploadUrls(): readonly string[] {
  const raw = (
    process.env.ARWEAVE_UPLOAD_URL ||
    process.env.ARWEAVE_IRYS_UPLOAD_URL ||
    ""
  )
    .trim()
    .replace(/\/+$/, "");
  if (raw) {
    try {
      const parsed = new URL(raw);
      if (parsed.protocol === "https:" || parsed.protocol === "http:") {
        return [parsed.toString().replace(/\/+$/, "")];
      }
    } catch {
      /* fallback to defaults */
    }
  }
  return ARDRIVE_TURBO_ENDPOINTS;
}

function loadRawArweaveSecret(): string | null {
  const dedicated = process.env.ARWEAVE_SOLANA_KEYPAIR?.trim();
  if (dedicated) return dedicated;
  const enabledFlag =
    process.env.ARWEAVE_DA_ENABLED === "true" ||
    process.env.ARWEAVE_DA_ENABLED === "1";
  if (enabledFlag) {
    const fallback = process.env.COMMITTER_KEYPAIR?.trim();
    if (fallback) return fallback;
  }
  return null;
}

/**
 * Loads the Solana Ed25519 keypair used to sign ANS-104 Arweave/Turbo DataItems.
 * Enabled automatically when `ARWEAVE_SOLANA_KEYPAIR` is set, or when
 * `ARWEAVE_DA_ENABLED=true` and `COMMITTER_KEYPAIR` is configured.
 * Returns `null` when disabled/unconfigured so existing IPFS + Solana Memo crons keep running.
 */
export function loadArweaveSignerKeypair(): Keypair | null {
  const raw = loadRawArweaveSecret();
  if (!raw) return null;
  let der: Buffer | null = null;
  let seedAndPub: Buffer | null = null;
  try {
    const parsed = parseSolanaEd25519Keypair(raw);
    der = parsed.privateKey.export({ format: "der", type: "pkcs8" }) as Buffer;
    if (der.length !== 48 || !der.subarray(0, 16).equals(ED25519_PKCS8_PREFIX)) {
      return null;
    }
    seedAndPub = Buffer.concat([der.subarray(16, 48), parsed.pubkeyBytes]);
    return Keypair.fromSecretKey(new Uint8Array(seedAndPub));
  } catch {
    return null;
  } finally {
    der?.fill(0);
    seedAndPub?.fill(0);
  }
}

export function isArweaveDaConfigured(): boolean {
  return Boolean(loadArweaveSignerKeypair());
}

function keypairToAns104Signer(signer: Keypair): Ans104Signer {
  const seed = Buffer.from(signer.secretKey.subarray(0, 32));
  const pkcs8 = Buffer.concat([ED25519_PKCS8_PREFIX, seed]);
  try {
    const privateKey = createPrivateKey({
      key: pkcs8,
      format: "der",
      type: "pkcs8",
    });
    return {
      mode: "local-keypair",
      ownerPubkeyBytes: Buffer.from(signer.publicKey.toBytes()),
      privateKey,
    };
  } finally {
    seed.fill(0);
    pkcs8.fill(0);
  }
}

/**
 * Builds and Ed25519-signs a spec-compliant ANS-104 DataItem (signature type 2 = Solana)
 * backed by `@ftdp/da-anchor`.
 */
export function buildSignedAns104DataItem(params: {
  data: Buffer;
  tags: ArweaveTag[];
  signer: Keypair;
}): { binary: Buffer; id: string } {
  const ansSigner = keypairToAns104Signer(params.signer);
  if (ansSigner.mode !== "local-keypair") {
    throw new Error("Expected local-keypair ANS-104 signer");
  }
  const serializedTags = serializeAns104Tags(params.tags);
  const deepHash48 = buildAns104SigningPayload({
    ownerPubkeyBytes: ansSigner.ownerPubkeyBytes,
    serializedTags,
    dataBytes: params.data,
  });
  const signature64 = sign(null, deepHash48, ansSigner.privateKey);
  const { rawDataItem, txId } = serializeSignedAns104DataItem({
    signature64,
    ownerPubkeyBytes: ansSigner.ownerPubkeyBytes,
    tags: params.tags,
    serializedTags,
    dataBytes: params.data,
  });
  return { binary: rawDataItem, id: txId };
}

/**
 * Permanently uploads a JSON protocol artifact (batch manifest, action bundle, tally receipt,
 * or RISC Zero proof) to Arweave via ArDrive Turbo as a signed ANS-104 DataItem (`@ftdp/da-anchor`).
 *
 * Non-blocking & graceful: returns `null` if Arweave DA is not configured or if the upload
 * fails, so IPFS + Solana Memo v2 anchoring continues without interruption.
 */
export async function uploadJsonToArweave(
  schemaName: string,
  payload: Record<string, unknown>,
  extraTags: ArweaveTag[] = [],
): Promise<ArweaveUploadResult | null> {
  const rawSecret = loadRawArweaveSecret();
  if (!rawSecret) return null;

  let ansSigner: Ans104Signer;
  try {
    const parsed = parseSolanaEd25519Keypair(rawSecret);
    ansSigner = {
      mode: "local-keypair",
      ownerPubkeyBytes: parsed.pubkeyBytes,
      privateKey: parsed.privateKey,
    };
  } catch {
    return null;
  }

  const jsonBytes = Buffer.from(JSON.stringify(payload), "utf8");
  const tags: ArweaveTag[] = [
    { name: "Content-Type", value: "application/json" },
    { name: "App-Name", value: "Comment-Protocol" },
    { name: "Protocol-Schema", value: schemaName },
    ...extraTags,
  ];

  const timeoutMs = Math.max(
    5_000,
    Number(process.env.ARWEAVE_UPLOAD_TIMEOUT_MS || 20_000) || 20_000,
  );

  const uploaded = await uploadAns104ToTurbo({
    dataBytes: jsonBytes,
    tags,
    signer: ansSigner,
    endpoints: getArweaveUploadUrls(),
    gatewayBase: getArweaveGatewayUrl(),
    timeoutMs,
    onWarn: (event) => {
      console.warn(`[arweave-da] ${schemaName}:`, JSON.stringify(event));
    },
  });

  if (!uploaded) return null;
  return {
    arweaveTxId: uploaded.txId,
    url: uploaded.arweaveUrl,
    byteLength: uploaded.dataByteLength,
  };
}

/**
 * Fetches a JSON artifact directly from Arweave gateway via `@ftdp/da-anchor`
 * with strict ID, redirect, and streaming size bounds.
 */
export async function fetchJsonFromArweave<T = unknown>(
  txId: string,
  maxBytes = MAX_ARWEAVE_FETCH_BYTES,
): Promise<T | null> {
  return daFetchJsonFromArweave<T>(txId, {
    gatewayBase: getArweaveGatewayUrl(),
    maxBytes,
    timeoutMs: 12_000,
  });
}
