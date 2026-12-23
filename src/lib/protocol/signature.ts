import nacl from "tweetnacl";
import { decodeBase58, isValidSolanaAddress } from "@commentzrus/protocol-sdk";
import type { CanonicalCommentV1 } from "./constants";
import { buildSignatureMessage } from "./canonical-comment";

export function verifyCommentSignature(comment: CanonicalCommentV1): boolean {
  try {
    const message = new TextEncoder().encode(buildSignatureMessage(comment));
    const signature = decodeBase58(comment.signature);
    const publicKey = decodeBase58(comment.author);
    if (!signature || signature.length !== 64 || !publicKey || publicKey.length !== 32) {
      return false;
    }
    return nacl.sign.detached.verify(message, signature, publicKey);
  } catch {
    return false;
  }
}

export function isValidSolanaPubkey(value: string): boolean {
  return isValidSolanaAddress(value);
}
