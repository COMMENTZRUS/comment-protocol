import { createPrivateKey, sign } from "node:crypto";
import { isIP } from "node:net";
import { Keypair } from "@solana/web3.js";
import { isPrivateHostname } from "@commentzrus/protocol-sdk";
import {
  ARDRIVE_TURBO_ENDPOINTS,
  ARWEAVE_GATEWAY_BASE,
  arweaveTxUrl as daArweaveTxUrl,
  buildAns104SigningPayload,
  isValidArweaveTxId,
  parseSolanaEd25519Keypair,
  serializeAns104Tags,
  serializeSignedAns104DataItem,
  uploadAns104ToTurbo,
  type Ans104Signer,
  type Ans104Tag,
} from "@ftdp/da-anchor";
import { isPrivateOrReservedIp } from "@/lib/ftdp/client";

const MAX_ARWEAVE_FETCH_BYTES = 512_000;
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

const DEFAULT_ARWEAVE_ALLOWED_HOSTS = [
  "arweave.net",
  "ar-io.dev",
  "g8way.io",
  "permagate.io",
] as const;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export type ArweaveTag = Ans104Tag;

export type ArweaveUploadResult = {
  arweaveTxId: string;
  url: string;
  byteLength: number;
};

export { isValidArweaveTxId, serializeAns104Tags };

function normalizeHostForAllowlist(hostname: string): string {
  return hostname.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
}

function isAllowedGatewayHost(
  hostname: string,
  allowedSuffixes: readonly string[],
): boolean {
  const host = normalizeHostForAllowlist(hostname);
  if (!host) return false;
  if (isPrivateHostname(host)) return false;
  if (isIP(host) !== 0) {
    // Reject all private/loopback/link-local/reserved IPs AND raw IP redirects not on allowlist.
    if (isPrivateOrReservedIp(host)) return false;
    return false;
  }
  return allowedSuffixes.some(
    (allowed) => host === allowed || host.endsWith(`.${allowed}`),
  );
}

/**
 * Shared SSRF-safe HTTPS fetch with manual redirect resolution (`<= 2` hops) strictly
 * enforcing HTTPS, no embedded credentials, private/loopback/link-local IP rejection,
 * and an explicit gateway hostname allowlist on EVERY hop (H-V4-15, L-V4-26).
 */
export async function fetchWithSafeGatewayRedirects(
  initialUrl: string,
  opts: {
    allowedHostSuffixes: readonly string[];
    headers?: HeadersInit;
    maxHops?: number;
    timeoutMs?: number;
  },
): Promise<Response | null> {
  const maxHops = Math.min(2, Math.max(0, opts.maxHops ?? 2));
  const timeoutMs = Math.max(1_000, opts.timeoutMs ?? 12_000);
  let currentUrl = initialUrl;

  for (let hop = 0; hop <= maxHops; hop += 1) {
    let parsed: URL;
    try {
      parsed = new URL(currentUrl);
    } catch {
      return null;
    }
    if (parsed.protocol !== "https:") {
      return null;
    }
    if (parsed.username || parsed.password) {
      return null;
    }
    if (!isAllowedGatewayHost(parsed.hostname, opts.allowedHostSuffixes)) {
      return null;
    }

    const res = await fetch(parsed.toString(), {
      headers: opts.headers,
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (REDIRECT_STATUSES.has(res.status)) {
      await res.body?.cancel().catch(() => {});
      if (hop >= maxHops) {
        return null;
      }
      const location = res.headers.get("location");
      if (!location) {
        return null;
      }
      try {
        currentUrl = new URL(location, parsed).toString();
      } catch {
        return null;
      }
      continue;
    }

    return res;
  }

  return null;
}

export function getArweaveGatewayUrl(): string {
  const raw = (process.env.ARWEAVE_GATEWAY_URL || ARWEAVE_GATEWAY_BASE)
    .trim()
    .replace(/\/+$/, "");
  try {
    const parsed = new URL(raw);
    const host = normalizeHostForAllowlist(parsed.hostname);
    if (
      parsed.protocol === "https:" &&
      !parsed.username &&
      !parsed.password &&
      !isPrivateHostname(host) &&
      (isIP(host) === 0 || !isPrivateOrReservedIp(host))
    ) {
      return parsed.toString().replace(/\/+$/, "");
    }
  } catch {
    /* fallback */
  }
  return ARWEAVE_GATEWAY_BASE;
}

function getArweaveAllowedHostSuffixes(): string[] {
  const hosts = new Set<string>(DEFAULT_ARWEAVE_ALLOWED_HOSTS);
  try {
    const parsed = new URL(getArweaveGatewayUrl());
    const host = normalizeHostForAllowlist(parsed.hostname);
    if (host && !isPrivateHostname(host) && isIP(host) === 0) {
      hosts.add(host);
    }
  } catch {
    /* ignore */
  }
  return Array.from(hosts);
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

export type ArweaveFetchResult<T = unknown> =
  | { status: "ok"; data: T }
  | { status: "not_found" }
  | { status: "transient_error" };

/**
 * Fetches a JSON artifact from the Arweave gateway while distinguishing permanent
 * 400/404/410 / malformed responses (`not_found`) from retryable 429/5xx/network
 * failures (`transient_error`) so force-include scans never stall on bogus IDs (H-12).
 */
export async function fetchJsonFromArweaveDetailed<T = unknown>(
  txId: string,
  maxBytes = MAX_ARWEAVE_FETCH_BYTES,
): Promise<ArweaveFetchResult<T>> {
  const cleanId = txId.trim();
  if (!isValidArweaveTxId(cleanId)) {
    return { status: "not_found" };
  }
  const url = `${getArweaveGatewayUrl()}/${cleanId}`;
  try {
    const res = await fetchWithSafeGatewayRedirects(url, {
      allowedHostSuffixes: getArweaveAllowedHostSuffixes(),
      headers: { Accept: "application/json" },
      maxHops: 2,
      timeoutMs: 12_000,
    });
    if (!res) {
      return { status: "transient_error" };
    }
    if (res.status === 400 || res.status === 404 || res.status === 410) {
      await res.body?.cancel().catch(() => {});
      return { status: "not_found" };
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return { status: "transient_error" };
    }

    const declared = Number(res.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel().catch(() => {});
      return { status: "not_found" };
    }

    let text: string;
    if (!res.body) {
      text = await res.text();
      if (Buffer.byteLength(text, "utf8") > maxBytes) {
        return { status: "not_found" };
      }
    } else {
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
              return { status: "not_found" };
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
      text = new TextDecoder("utf-8").decode(combined);
    }

    try {
      return { status: "ok", data: JSON.parse(text) as T };
    } catch {
      return { status: "not_found" };
    }
  } catch {
    return { status: "transient_error" };
  }
}

/**
 * Fetches a JSON artifact directly from Arweave gateway using the shared safe
 * redirect resolver and streaming size bounds (H-V4-15, L-V4-26).
 */
export async function fetchJsonFromArweave<T = unknown>(
  txId: string,
  maxBytes = MAX_ARWEAVE_FETCH_BYTES,
): Promise<T | null> {
  const res = await fetchJsonFromArweaveDetailed<T>(txId, maxBytes);
  return res.status === "ok" ? res.data : null;
}
