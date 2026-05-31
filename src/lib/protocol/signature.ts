import bs58 from "bs58";
import nacl from "tweetnacl";
import type { CanonicalCommentV1 } from "./constants";
import { buildSignatureMessage } from "./canonical-comment";

export function verifyCommentSignature(comment: CanonicalCommentV1): boolean {
  try {
    const message = new TextEncoder().encode(buildSignatureMessage(comment));
    const signature = bs58.decode(comment.signature);
    const publicKey = bs58.decode(comment.author);
    return nacl.sign.detached.verify(message, signature, publicKey);
  } catch {
    return false;
  }
}

export function isValidSolanaPubkey(value: string): boolean {
  try {
    const bytes = bs58.decode(value);
    return bytes.length === 32;
  } catch {
    return false;
  }
}
