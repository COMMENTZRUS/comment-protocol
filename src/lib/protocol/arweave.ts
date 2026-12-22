import { createHash } from "node:crypto";
import { Keypair } from "@solana/web3.js";
import bs58 from "bs58";
import nacl from "tweetnacl";

const DEFAULT_ARWEAVE_UPLOAD_URL = "https://upload.ardrive.io/v1/tx/solana";
const FALLBACK_ARWEAVE_UPLOAD_URL = "https://turbo.ardrive.io/tx/solana";
const DEFAULT_ARWEAVE_GATEWAY = "https://arweave.net";
const ARWEAVE_TX_ID_RE = /^[A-Za-z0-9_-]{43}$/;
const MAX_ARWEAVE_FETCH_BYTES = 512_000;

export type ArweaveTag = {
  name: string;
  value: string;
};

export type ArweaveUploadResult = {
  arweaveTxId: string;
  url: string;
  byteLength: number;
};

export function isValidArweaveTxId(txId: string): boolean {
  return typeof txId === "string" && ARWEAVE_TX_ID_RE.test(txId);
}

export function getArweaveGatewayUrl(): string {
  const raw = (process.env.ARWEAVE_GATEWAY_URL || DEFAULT_ARWEAVE_GATEWAY)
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
  return DEFAULT_ARWEAVE_GATEWAY;
}

export function arweaveTxUrl(txId: string): string {
  return `${getArweaveGatewayUrl()}/${encodeURIComponent(txId)}`;
}

function getArweaveUploadUrls(): string[] {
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
  return [DEFAULT_ARWEAVE_UPLOAD_URL, FALLBACK_ARWEAVE_UPLOAD_URL];
}

function parseSolanaKeypair(raw: string | undefined): Keypair | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  try {
    if (trimmed.startsWith("[")) {
      return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(trimmed) as number[]));
    }
    return Keypair.fromSecretKey(bs58.decode(trimmed));
  } catch {
    return null;
  }
}

/**
 * Loads the Solana Ed25519 keypair used to sign ANS-104 Arweave/Irys DataItems.
 * Enabled automatically when `ARWEAVE_SOLANA_KEYPAIR` is set, or when
 * `ARWEAVE_DA_ENABLED=true` and `COMMITTER_KEYPAIR` is configured.
 * Returns `null` when disabled/unconfigured so existing IPFS + Solana Memo crons keep running.
 */
export function loadArweaveSignerKeypair(): Keypair | null {
  const dedicated = parseSolanaKeypair(process.env.ARWEAVE_SOLANA_KEYPAIR);
  if (dedicated) return dedicated;
  const enabledFlag =
    process.env.ARWEAVE_DA_ENABLED === "true" ||
    process.env.ARWEAVE_DA_ENABLED === "1";
  if (enabledFlag) {
    return parseSolanaKeypair(process.env.COMMITTER_KEYPAIR);
  }
  return null;
}

export function isArweaveDaConfigured(): boolean {
  return Boolean(loadArweaveSignerKeypair());
}

/** Encode unsigned integer as Avro zig-zag varint (used by ANS-104 tags). */
function encodeAvroLong(n: number): Buffer {
  let zz = (BigInt(n) << BigInt(1)) ^ (BigInt(n) >> BigInt(63));
  const bytes: number[] = [];
  while (zz >= BigInt(0x80)) {
    bytes.push(Number((zz & BigInt(0x7f)) | BigInt(0x80)));
    zz >>= BigInt(7);
  }
  bytes.push(Number(zz));
  return Buffer.from(bytes);
}

/** Serialize ANS-104 DataItem tags in canonical Apache Avro array-of-records format. */
export function serializeAns104Tags(tags: ArweaveTag[]): Buffer {
  if (tags.length === 0) return Buffer.alloc(0);
  const parts: Buffer[] = [encodeAvroLong(tags.length)];
  for (const tag of tags) {
    const nameBuf = Buffer.from(tag.name, "utf8");
    const valBuf = Buffer.from(tag.value, "utf8");
    parts.push(encodeAvroLong(nameBuf.length), nameBuf);
    parts.push(encodeAvroLong(valBuf.length), valBuf);
  }
  parts.push(Buffer.from([0x00])); // Avro end-of-array block marker
  return Buffer.concat(parts);
}

function sha384(data: Buffer): Buffer {
  return createHash("sha384").update(data).digest();
}

type DeepHashChunk = Buffer | DeepHashChunk[];

/** Arweave / ANS-104 recursive SHA-384 DeepHash. */
function deepHash(chunk: DeepHashChunk): Buffer {
  if (Array.isArray(chunk)) {
    const tag = Buffer.concat([
      Buffer.from("list", "utf8"),
      Buffer.from(String(chunk.length), "utf8"),
    ]);
    let acc = sha384(tag);
    for (const item of chunk) {
      acc = sha384(Buffer.concat([acc, deepHash(item)]));
    }
    return acc;
  }
  const tag = Buffer.concat([
    Buffer.from("blob", "utf8"),
    Buffer.from(String(chunk.byteLength), "utf8"),
  ]);
  return sha384(Buffer.concat([sha384(tag), sha384(chunk)]));
}

function writeU64LE(n: number): Buffer {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64LE(BigInt(n), 0);
  return buf;
}

/**
 * Builds and Ed25519-signs a spec-compliant ANS-104 DataItem (signature type 2 = Solana)
 * with zero external SDK dependencies.
 */
export function buildSignedAns104DataItem(params: {
  data: Buffer;
  tags: ArweaveTag[];
  signer: Keypair;
}): { binary: Buffer; id: string } {
  const sigTypeBuf = Buffer.from([0x02, 0x00]); // ANS-104 SignatureConfig.SOLANA = 2 (uint16 LE)
  const ownerBuf = Buffer.from(params.signer.publicKey.toBytes()); // 32 bytes
  const serializedTags = serializeAns104Tags(params.tags);

  const signatureData = deepHash([
    Buffer.from("dataitem", "utf8"),
    Buffer.from("1", "utf8"),
    Buffer.from("2", "utf8"),
    ownerBuf,
    Buffer.alloc(0), // target (absent)
    Buffer.alloc(0), // anchor (absent)
    serializedTags,
    params.data,
  ]);

  const signature = Buffer.from(
    nacl.sign.detached(new Uint8Array(signatureData), params.signer.secretKey),
  );

  // ANS-104 DataItem ID = base64url(sha256(signature))
  const id = createHash("sha256").update(signature).digest("base64url");

  const binary = Buffer.concat([
    sigTypeBuf,
    signature, // 64 bytes
    ownerBuf, // 32 bytes
    Buffer.from([0x00]), // target present = false
    Buffer.from([0x00]), // anchor present = false
    writeU64LE(params.tags.length),
    writeU64LE(serializedTags.byteLength),
    serializedTags,
    params.data,
  ]);

  return { binary, id };
}

/**
 * Permanently uploads a JSON protocol artifact (batch manifest, action bundle, tally receipt,
 * or RISC Zero proof) to Arweave via Irys as a signed ANS-104 DataItem.
 *
 * Non-blocking & graceful: returns `null` if Arweave DA is not configured or if the upload
 * fails, so IPFS + Solana Memo v2 anchoring continues without interruption.
 */
export async function uploadJsonToArweave(
  schemaName: string,
  payload: Record<string, unknown>,
  extraTags: ArweaveTag[] = [],
): Promise<ArweaveUploadResult | null> {
  const signer = loadArweaveSignerKeypair();
  if (!signer) return null;

  const jsonBytes = Buffer.from(JSON.stringify(payload), "utf8");
  const tags: ArweaveTag[] = [
    { name: "Content-Type", value: "application/json" },
    { name: "App-Name", value: "Comment-Protocol" },
    { name: "Protocol-Schema", value: schemaName },
    ...extraTags,
  ];

  const { binary, id } = buildSignedAns104DataItem({
    data: jsonBytes,
    tags,
    signer,
  });

  const uploadUrls = getArweaveUploadUrls();
  const timeoutMs = Math.max(
    5_000,
    Number(process.env.ARWEAVE_UPLOAD_TIMEOUT_MS || 20_000) || 20_000,
  );

  for (const uploadUrl of uploadUrls) {
    try {
      const res = await fetch(uploadUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/octet-stream",
        },
        body: new Uint8Array(binary),
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (!res.ok) {
        const errText = await res.text().catch(() => "");
        console.warn(
          `[arweave-da] Upload failed (${res.status}) on ${uploadUrl} for ${schemaName}: ${errText.slice(0, 180)}`,
        );
        continue;
      }

      const resJson = (await res.json().catch(() => null)) as { id?: unknown } | null;
      if (
        !resJson ||
        typeof resJson.id !== "string" ||
        !isValidArweaveTxId(resJson.id) ||
        resJson.id !== id
      ) {
        console.warn(
          `[arweave-da] Upload response ID mismatch on ${uploadUrl} for ${schemaName}: expected=${id} got=${String(resJson?.id ?? "")}`,
        );
        continue;
      }

      return {
        arweaveTxId: resJson.id,
        url: arweaveTxUrl(resJson.id),
        byteLength: jsonBytes.byteLength,
      };
    } catch (err) {
      console.warn(
        `[arweave-da] Upload error on ${uploadUrl} for ${schemaName}:`,
        err instanceof Error ? err.message : String(err),
      );
    }
  }
  return null;
}

async function readResponseTextWithLimit(
  res: Response,
  maxBytes: number,
  controller?: AbortController,
): Promise<string | null> {
  const contentLengthHeader = res.headers.get("content-length");
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      controller?.abort();
      await res.body?.cancel().catch(() => {});
      return null;
    }
  }
  if (!res.body) {
    return null;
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
          controller?.abort();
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

/**
 * Fetches a JSON artifact directly from Arweave gateway with strict ID, redirect, and streaming size bounds.
 */
export async function fetchJsonFromArweave<T = unknown>(
  txId: string,
  maxBytes = MAX_ARWEAVE_FETCH_BYTES,
): Promise<T | null> {
  if (!isValidArweaveTxId(txId)) return null;
  const safeMaxBytes = Math.max(1, Math.floor(maxBytes));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12_000);
  try {
    const res = await fetch(arweaveTxUrl(txId), {
      headers: { Accept: "application/json" },
      redirect: "error",
      signal: controller.signal,
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    const text = await readResponseTextWithLimit(res, safeMaxBytes, controller);
    if (!text) return null;
    return JSON.parse(text) as T;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
