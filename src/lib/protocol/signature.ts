import { createPublicKey, verify as ed25519Verify } from "node:crypto";
import {
  decodeBase58,
  isCanonicalEd25519PointBytes,
  isCanonicalEd25519Signature,
  isLowOrderEd25519Point,
  isValidSolanaAddress,
} from "@commentzrus/protocol-sdk";
import type { CanonicalCommentV1 } from "./constants";
import { buildSignatureMessage } from "./canonical-comment";

// ASN.1 SPKI DER prefix for a raw 32-byte Ed25519 public key (RFC 8410)
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

/**
 * Strictly decodes a 64-byte Base58 Ed25519 signature and enforces RFC-8032 /
 * `ed25519-dalek::verify_strict` canonicality (`S < L`, canonical non-low-order `R`).
 * Rejects Base64 and hex encodings so every accepted signature is accepted by `contracts/zk-tally`.
 */
export function decodeCanonicalBase58Ed25519Signature(
  signatureB58: string,
): Uint8Array | null {
  if (
    typeof signatureB58 !== "string" ||
    signatureB58.length === 0 ||
    signatureB58.length > 96
  ) {
    return null;
  }
  const bytes = decodeBase58(signatureB58, 96);
  if (!bytes || bytes.length !== 64 || !isCanonicalEd25519Signature(bytes)) {
    return null;
  }
  return bytes;
}

export function isCanonicalBase58Ed25519Signature(signatureB58: string): boolean {
  return decodeCanonicalBase58Ed25519Signature(signatureB58) !== null;
}

/**
 * Strict RFC-8032 / `ed25519-dalek::verify_strict` parity verifier:
 * - Strictly requires Base58 encoding for both 32-byte pubkey and 64-byte signature
 * - Rejects non-canonical public keys (`y >= p` / non-canonical `x = 0` sign bit)
 * - Rejects all 8 small-order / identity torsion points on `pubkey` and signature `R`
 * - Rejects malleable `S >= L` signatures
 * - Verifies using Node's native OpenSSL Ed25519 implementation
 */
export function verifyEd25519Strict(
  messageStr: string,
  signatureB58: string,
  pubkeyB58: string,
): boolean {
  try {
    if (
      typeof messageStr !== "string" ||
      typeof signatureB58 !== "string" ||
      typeof pubkeyB58 !== "string" ||
      signatureB58.length === 0 ||
      signatureB58.length > 96 ||
      pubkeyB58.length === 0 ||
      pubkeyB58.length > 48
    ) {
      return false;
    }
    const publicKey = decodeBase58(pubkeyB58, 48);
    if (
      !publicKey ||
      publicKey.length !== 32 ||
      !isCanonicalEd25519PointBytes(publicKey) ||
      isLowOrderEd25519Point(publicKey)
    ) {
      return false;
    }
    const signature = decodeCanonicalBase58Ed25519Signature(signatureB58);
    if (!signature) {
      return false;
    }
    const keyObj = createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(publicKey)]),
      format: "der",
      type: "spki",
    });
    return ed25519Verify(null, Buffer.from(messageStr, "utf8"), keyObj, Buffer.from(signature));
  } catch {
    return false;
  }
}

export function verifyCommentSignature(comment: CanonicalCommentV1): boolean {
  try {
    return verifyEd25519Strict(
      buildSignatureMessage(comment),
      comment.signature,
      comment.author,
    );
  } catch {
    return false;
  }
}

const ETH_ADDRESS_RE = /^0x[a-fA-F0-9]{40}$/;

export function isValidSolanaPubkey(value: string): boolean {
  return isValidSolanaAddress(value);
}

export function isValidEthAddress(value: string): boolean {
  return typeof value === "string" && ETH_ADDRESS_RE.test(value);
}
