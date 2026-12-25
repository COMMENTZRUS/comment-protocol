import { describe, expect, it, vi } from "vitest";
import nacl from "tweetnacl";
import {
  encodeBase58,
  buildUnsignedComment as sdkBuildUnsignedComment,
  buildSignatureMessage as sdkBuildSignatureMessage,
  attachSignature as sdkAttachSignature,
} from "@commentzrus/protocol-sdk";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import { verifyCommentSignature, verifyEd25519Strict } from "@/lib/protocol/signature";
import {
  compareRfc3339Utc,
  parseSignedVote,
  parseStrictRfc3339Utc,
} from "@/lib/protocol/canonical-action";
import { parseCanonicalComment, safeThreadUrl } from "@/lib/protocol/service";
import { parseTopNewsTargetUrl } from "@/lib/protocol/category";

describe("Audit v3 remediation — crypto strictness, schema parity, and URL hardening", () => {
  it("C-3: rejects Ed25519 identity-point forgery and malleable S+L signatures", () => {
    const idPoint = new Uint8Array(32);
    idPoint[0] = 1; // canonical Ed25519 identity point (0, 1)
    const fakeSig = new Uint8Array(64);
    fakeSig[0] = 1; // R = identity, S = 0

    const idPkB58 = encodeBase58(idPoint);
    const idSigB58 = encodeBase58(fakeSig);

    // Confirm tweetnacl 1.0.3 would have accepted this forgery, while our strict verifier rejects it!
    expect(nacl.sign.detached.verify(new TextEncoder().encode("anything"), fakeSig, idPoint)).toBe(true);
    expect(verifyEd25519Strict("anything", idSigB58, idPkB58)).toBe(false);

    const kp = nacl.sign.keyPair();
    const author = encodeBase58(kp.publicKey);
    const unsigned = sdkBuildUnsignedComment({
      author,
      target: { type: "url", id: "https://topnews.network/crypto/item/42" },
      body: "Valid signed comment",
      client: "vitest-audit-v3",
    });
    const msg = sdkBuildSignatureMessage(unsigned);
    const sigBytes = nacl.sign.detached(new TextEncoder().encode(msg), kp.secretKey);
    const validComment = sdkAttachSignature(unsigned, encodeBase58(sigBytes));
    expect(verifyCommentSignature(validComment)).toBe(true);

    // Add L to S -> malleable signature must be rejected by both SDK attachSignature AND backend verifier
    const L = (BigInt(1) << BigInt(252)) + BigInt("27742317777372353535851937790883648493");
    let sVal = BigInt(0);
    for (let i = 63; i >= 32; i--) sVal = (sVal << BigInt(8)) | BigInt(sigBytes[i]);
    const malleableS = sVal + L;
    const malleableSig = Uint8Array.from(sigBytes);
    let tmp = malleableS;
    for (let i = 32; i < 64; i++) {
      malleableSig[i] = Number(tmp & BigInt(0xff));
      tmp >>= BigInt(8);
    }
    const malleableB58 = encodeBase58(malleableSig);
    expect(() => sdkAttachSignature(unsigned, malleableB58)).toThrow();
    expect(verifyCommentSignature({ ...unsigned, signature: malleableB58 })).toBe(false);
  });

  it("C-3 & H-4: enforces strict RFC-3339 UTC Z timestamps and nanosecond comparisons", () => {
    expect(parseStrictRfc3339Utc("2026-12-25T10:00:00Z")).not.toBeNull();
    expect(parseStrictRfc3339Utc("2026-12-25T10:00:00.123456789Z")).not.toBeNull();
    expect(parseStrictRfc3339Utc("2026-12-25T10:00:00+05:00")).toBeNull();
    expect(parseStrictRfc3339Utc("2026-12-25 10:00:00Z")).toBeNull();
    expect(parseStrictRfc3339Utc("2026-02-30T10:00:00Z")).toBeNull();

    expect(
      compareRfc3339Utc("2026-12-25T10:00:00.000000001Z", "2026-12-25T10:00:00.000000002Z"),
    ).toBe(-1);
    expect(
      compareRfc3339Utc("2026-12-25T10:00:00.5Z", "2026-12-25T10:00:00.123Z"),
    ).toBe(1);
  });

  it("H-6 & M-16: validates app_context flat primitives, limited_markdown, title, and strict vote fields", () => {
    const kp = nacl.sign.keyPair();
    const author = encodeBase58(kp.publicKey);
    const unsigned = sdkBuildUnsignedComment({
      author,
      target: { type: "url", id: "https://topnews.network/crypto/item/100" },
      body: "Hello markdown",
      body_format: "limited_markdown",
      title: "Headline Title",
      app_context: { itemId: "100", authorUsername: "alice" },
      client: "topnews-web",
    });
    const sig = encodeBase58(
      nacl.sign.detached(new TextEncoder().encode(sdkBuildSignatureMessage(unsigned)), kp.secretKey),
    );
    const valid = sdkAttachSignature(unsigned, sig);
    const parsed = parseCanonicalComment(valid);
    expect(parsed).not.toBeNull();
    expect(parsed?.body_format).toBe("limited_markdown");
    expect(parsed?.title).toBe("Headline Title");

    // Deeply nested app_context (DoS vector) MUST be rejected
    let nested: Record<string, unknown> = { a: 1 };
    for (let i = 0; i < 25; i++) nested = { next: nested };
    expect(parseCanonicalComment({ ...valid, app_context: nested })).toBeNull();

    // Non-UTC timestamp in comment MUST be rejected
    expect(
      parseCanonicalComment({ ...valid, created_at: "2026-12-25T10:00:00+00:00" }),
    ).toBeNull();

    // parseSignedVote enforces valid pubkey, 64-hex cid_hash, strict UTC Z, and value ∈ {-1,0,1}
    expect(
      parseSignedVote({
        protocol: "comment-protocol",
        schema: "vote.v1",
        voter: author,
        comment_id: "a".repeat(64),
        comment_cid_hash: "b".repeat(64),
        value: 0,
        created_at: "2026-12-25T10:00:00.000Z",
        nonce: "n-1",
        client: "topnews-web",
        signature: sig,
      }),
    ).not.toBeNull();
    expect(
      parseSignedVote({
        protocol: "comment-protocol",
        schema: "vote.v1",
        voter: "not-a-pubkey",
        comment_id: "a".repeat(64),
        comment_cid_hash: "not-hex",
        value: 1,
        created_at: "2026-12-25T10:00:00+05:00",
        nonce: "n-1",
        client: "topnews-web",
        signature: sig,
      }),
    ).toBeNull();
  });

  it("C-1, C-2 & L-10: validates TopNews target URLs and rewrites /headline/ links cleanly", () => {
    expect(parseTopNewsTargetUrl("https://topnews.network/crypto/headline/item-1")).toEqual({
      boardSlug: "crypto",
      categoryTag: "Crypto",
      kind: "headline",
      itemId: "item-1",
    });
    expect(parseTopNewsTargetUrl("https://evil.com/crypto/headline/item-1")).toBeNull();
    expect(parseTopNewsTargetUrl("https://topnews.network/crypto/headline/..")).toBeNull();
    expect(safeThreadUrl("https://topnews.network/crypto/headline/abc123")).toBe(
      "/crypto/item/abc123",
    );
  });
});
