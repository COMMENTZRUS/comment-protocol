import crypto from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import nacl from "tweetnacl";
import {
  attachSignature as sdkAttachSignature,
  buildSignatureMessage as sdkBuildSignatureMessage,
  buildUnsignedComment as sdkBuildUnsignedComment,
  computeContentAddressedCommentId as sdkComputeContentAddressedCommentId,
  encodeBase58,
} from "@commentzrus/protocol-sdk";

const prismaMocks = vi.hoisted(() => ({
  protocolComment: {
    findFirst: vi.fn(),
    findMany: vi.fn(),
    findUnique: vi.fn(),
    create: vi.fn(),
  },
  protocolApp: {
    findUnique: vi.fn(),
  },
  protocolIpfsBlob: {
    findMany: vi.fn(),
  },
  user: {
    findUnique: vi.fn(),
  },
  protocolThreadGate: {
    findUnique: vi.fn(),
  },
}));

const privyMocks = vi.hoisted(() => ({
  verifyPrivyUserOwnsSolanaWallet: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({ prisma: prismaMocks }));
vi.mock("@/lib/privy", () => privyMocks);
vi.mock("@/lib/protocol/ipfs", () => ({
  pinCommentObject: vi.fn(async (c: unknown) => {
    const cid = `bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi`;
    const cidHash = crypto.createHash("sha256").update(cid, "utf8").digest("hex");
    void c;
    return { cid, cidHash };
  }),
  pinJsonObject: vi.fn(async () => ({ cid: "bafyproofcid", cidHash: "a".repeat(64) })),
  verifyCidHash: vi.fn((cid: string, hash: string) =>
    crypto.createHash("sha256").update(cid, "utf8").digest("hex") === hash,
  ),
  fetchCommentObjectByCid: vi.fn(),
}));
vi.mock("@/lib/protocol/arweave", () => ({
  uploadJsonToArweave: vi.fn(async () => null),
  fetchJsonFromArweave: vi.fn(async () => null),
  isValidArweaveTxId: vi.fn((s: string) => /^[A-Za-z0-9_-]{43}$/.test(s)),
}));
vi.mock("@/lib/protocol/reputation", () => ({
  bumpReputationOnComment: vi.fn(async () => {}),
}));
vi.mock("@/lib/protocol/wallet-aged-tier", () => ({
  maybeBumpWalletAgedTier: vi.fn(async () => {}),
}));
vi.mock("@/lib/protocol/thread-gate", () => ({
  checkThreadGate: vi.fn(async () => ({ allowed: true })),
}));

import { computeContentAddressedCommentId } from "@/lib/protocol/canonical-comment";
import {
  buildDeleteSignatureMessage,
  buildModerationSignatureMessage,
  buildVoteSignatureMessage,
  parseSignedDelete,
  parseSignedModeration,
  parseSignedVote,
} from "@/lib/protocol/canonical-action";
import {
  categoryTagFromTargetId,
  parseTopNewsTargetUrl,
  resolveTopNewsBoardInfo,
} from "@/lib/protocol/category";
import {
  buildForceCommentMemo,
  isPermanentMemoValidationError,
  parseForceIncludeMemo,
} from "@/lib/protocol/force-include";
import {
  buildPoolTallyWitness,
  JOURNAL_TOTAL_LEN,
  parseAndVerifyTallyJournal,
} from "@/lib/protocol/risc0-prover";
import {
  DuplicateCommentError,
  ingestSignedComment,
  parseCanonicalComment,
  PermanentValidationError,
  voteProtocolComment,
  WalletOwnershipError,
} from "@/lib/protocol/service";
import { verifyEd25519Strict } from "@/lib/protocol/signature";
import { computeTopicHash } from "@/lib/prize-pools/config";
import { sha256Hex } from "@/lib/protocol/target";

// Standalone indexer crypto verification (ESM)
import * as indexerCrypto from "../../../../indexer/src/crypto.mjs";

function makeSignedComment(overrides?: {
  kp?: nacl.SignKeyPair;
  target?: { type: "url" | "domain"; id: string };
  body?: string;
  client?: string;
  parent?: string | null;
  created_at?: string;
  app_context?: Record<string, string | number | boolean | null>;
}) {
  const kp = overrides?.kp ?? nacl.sign.keyPair();
  const author = encodeBase58(kp.publicKey);
  const unsigned = sdkBuildUnsignedComment({
    author,
    target: overrides?.target ?? {
      type: "url",
      id: "https://topnews.network/crypto/item/123",
    },
    body: overrides?.body ?? "Protocol audit test comment",
    client: overrides?.client ?? "topnews-web",
    parent: overrides?.parent ?? null,
    created_at: overrides?.created_at ?? new Date().toISOString(),
    ...(overrides?.app_context !== undefined ? { app_context: overrides.app_context } : {}),
  });
  const msg = sdkBuildSignatureMessage(unsigned);
  const sigBytes = nacl.sign.detached(new TextEncoder().encode(msg), kp.secretKey);
  const sigB58 = encodeBase58(sigBytes);
  const signed = sdkAttachSignature(unsigned, sigB58);
  return { kp, author, unsigned, msg, sigBytes, sigB58, signed };
}

function encodeCanonicalJournalHex(params: {
  epochYyyymmdd: number;
  poolTopicHash: Buffer;
  dailyVoteRoot: Buffer;
  winners: Array<{
    solanaPubkey: Uint8Array;
    evmAddress?: Uint8Array;
    score: bigint;
    commentCount: number;
  }>;
}): string {
  const buf = Buffer.alloc(JOURNAL_TOTAL_LEN);
  buf.writeUInt32BE(params.epochYyyymmdd, 0);
  params.poolTopicHash.copy(buf, 4);
  params.dailyVoteRoot.copy(buf, 36);
  buf.writeUInt8(params.winners.length, 68);
  params.winners.forEach((w, idx) => {
    const off = 69 + idx * 64;
    Buffer.from(w.solanaPubkey).copy(buf, off);
    if (w.evmAddress) {
      Buffer.from(w.evmAddress).copy(buf, off + 32);
    }
    buf.writeBigUInt64BE(w.score, off + 52);
    buf.writeUInt32BE(w.commentCount, off + 60);
  });
  return buf.toString("hex");
}

describe("v3 audit fixes — comment-protocol core, witness, journal, and indexer", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.TOPNEWS_HEADLINE_ATTESTATION_SECRET;
    delete process.env.TOPNEWS_HEADLINE_ATTESTATION_REQUIRED;
  });

  it("C-V3-1: parseCanonicalComment preserves app_context as plain object with SDK ID parity & Force-Include roundtrip", () => {
    const ctx = {
      zeta: "last",
      alpha: "first",
      count: 42,
      verified: true,
      note: null,
    };
    const { signed } = makeSignedComment({ app_context: ctx });
    const parsed = parseCanonicalComment(signed);

    expect(parsed).not.toBeNull();
    expect(Array.isArray(parsed!.app_context)).toBe(false);
    expect(parsed!.app_context).toEqual({
      alpha: "first",
      count: 42,
      note: null,
      verified: true,
      zeta: "last",
    });
    expect(Object.keys(parsed!.app_context!)).toEqual([
      "alpha",
      "count",
      "note",
      "verified",
      "zeta",
    ]);

    // Exact content-addressed comment ID parity with @commentzrus/protocol-sdk
    const sdkId = sdkComputeContentAddressedCommentId(signed);
    const serverId = computeContentAddressedCommentId(parsed!);
    expect(serverId).toBe(sdkId);

    // Force-Include memo roundtrip MUST match the SDK ID
    const { memoText } = buildForceCommentMemo({
      appId: "topnews",
      commentId: sdkId,
      cid: "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
    });
    const parsedMemo = parseForceIncludeMemo(memoText);
    expect(parsedMemo).not.toBeNull();
    expect(parsedMemo?.t).toBe("fc");
    if (parsedMemo?.t === "fc") {
      expect(parsedMemo.id).toBe(serverId);
    }

    // Prototype pollution keys and non-finite numbers in app_context MUST be rejected
    const protoPayload = JSON.parse(
      JSON.stringify({ ...signed, app_context: { ok: "1" } }).replace(
        '"ok":"1"',
        '"__proto__":"polluted"',
      ),
    );
    expect(parseCanonicalComment(protoPayload)).toBeNull();
    expect(
      parseCanonicalComment({
        ...signed,
        app_context: { bad: Number.NaN } as unknown as Record<string, unknown>,
      }),
    ).toBeNull();
    expect(
      parseCanonicalComment({
        ...signed,
        app_context: { bad: Number.POSITIVE_INFINITY } as unknown as Record<string, unknown>,
      }),
    ).toBeNull();
  });

  it("C-V3-3: rejects valid 88-char Base64 Ed25519 signatures across verifier and all parsers", () => {
    const { kp, author, msg, sigBytes, sigB58, signed } = makeSignedComment();
    const sigBase64 = Buffer.from(sigBytes).toString("base64");
    expect(sigBase64.length).toBe(88);

    // Base58 passes, Base64 MUST fail
    expect(verifyEd25519Strict(msg, sigB58, author)).toBe(true);
    expect(verifyEd25519Strict(msg, sigBase64, author)).toBe(false);

    // parseCanonicalComment rejects Base64 signature
    expect(parseCanonicalComment(signed)).not.toBeNull();
    expect(parseCanonicalComment({ ...signed, signature: sigBase64 })).toBeNull();

    // parseSignedVote rejects Base64 signature
    const voteBase = {
      protocol: "comment-protocol" as const,
      schema: "vote.v1" as const,
      voter: author,
      comment_id: "a".repeat(64),
      comment_cid_hash: "b".repeat(64),
      value: 1 as const,
      created_at: "2026-12-26T10:00:00.000Z",
      nonce: "vote-nonce-1",
      client: "topnews-web",
    };
    const voteSigBytes = nacl.sign.detached(
      new TextEncoder().encode(buildVoteSignatureMessage(voteBase)),
      kp.secretKey,
    );
    const voteSigB58 = encodeBase58(voteSigBytes);
    const voteSigB64 = Buffer.from(voteSigBytes).toString("base64");
    expect(parseSignedVote({ ...voteBase, signature: voteSigB58 })).not.toBeNull();
    expect(parseSignedVote({ ...voteBase, signature: voteSigB64 })).toBeNull();

    // parseSignedDelete rejects Base64 signature
    const delBase = {
      protocol: "comment-protocol" as const,
      schema: "delete.v1" as const,
      author,
      comment_id: "a".repeat(64),
      comment_cid_hash: "b".repeat(64),
      created_at: "2026-12-26T10:00:00.000Z",
      nonce: "del-nonce-1",
      client: "topnews-web",
    };
    const delSigBytes = nacl.sign.detached(
      new TextEncoder().encode(buildDeleteSignatureMessage(delBase)),
      kp.secretKey,
    );
    const delSigB58 = encodeBase58(delSigBytes);
    const delSigB64 = Buffer.from(delSigBytes).toString("base64");
    expect(parseSignedDelete({ ...delBase, signature: delSigB58 })).not.toBeNull();
    expect(parseSignedDelete({ ...delBase, signature: delSigB64 })).toBeNull();

    // parseSignedModeration rejects Base64 signature
    const modBase = {
      protocol: "comment-protocol" as const,
      schema: "moderation.v1" as const,
      moderator: author,
      comment_id: "a".repeat(64),
      action: "hide" as const,
      note_hash: "c".repeat(64),
      created_at: "2026-12-26T10:00:00.000Z",
      nonce: "mod-nonce-1",
      client: "admin",
    };
    const modSigBytes = nacl.sign.detached(
      new TextEncoder().encode(buildModerationSignatureMessage(modBase)),
      kp.secretKey,
    );
    expect(
      parseSignedModeration({ ...modBase, signature: encodeBase58(modSigBytes) }),
    ).not.toBeNull();
    expect(
      parseSignedModeration({
        ...modBase,
        signature: Buffer.from(modSigBytes).toString("base64"),
      }),
    ).toBeNull();
  });

  it("H-V3-4: classifies all permanent ingest validation errors so Force-Include cursor never freezes", () => {
    const permanentCases: unknown[] = [
      new PermanentValidationError("Custom permanent rule"),
      new DuplicateCommentError("Headline root comment already exists"),
      new WalletOwnershipError("Authenticated user does not own author wallet"),
      new Error("Invalid URL target"),
      new Error("Target ID must be normalized"),
      new Error("Invalid TopNews target URL"),
      new Error("Private board comments are not permitted on public protocol"),
      new Error("Headline root cannot be a reply"),
      new Error("Headline root comments are not permitted via force-include"),
      new Error("Authentication required for TopNews headline root"),
      new Error("Invalid headline attestation"),
      new Error("Headline root comment already exists"),
      new Error("Invalid signature"),
      new Error("Minimum humanity tier 1 required"),
      new Error("Requires verified human"),
    ];
    for (const err of permanentCases) {
      expect(isPermanentMemoValidationError(err)).toBe(true);
    }

    // Transient infrastructure errors MUST NOT be swallowed as permanent
    expect(isPermanentMemoValidationError(new Error("ECONNRESET"))).toBe(false);
    expect(isPermanentMemoValidationError(new Error("Can't reach database server"))).toBe(false);
    expect(isPermanentMemoValidationError("non-error")).toBe(false);
  });

  it("H-V3-5: rejects TopNews headline roots via force-include, enforces attestation when configured, and handles P2002 race", async () => {
    const { signed } = makeSignedComment({
      target: { type: "url", id: "https://topnews.network/crypto/headline/item-42" },
      client: "topnews-headline",
      parent: null,
    });

    // 1. Permissionless solana_force_include MUST NEVER be exempted for headline roots
    await expect(
      ingestSignedComment(signed, {
        appId: "topnews",
        userId: "user-1",
        source: "solana_force_include",
      }),
    ).rejects.toThrow("Headline root comments are not permitted via force-include");

    // 2. When TOPNEWS_HEADLINE_ATTESTATION_REQUIRED=true and secret is unset, fail closed
    process.env.TOPNEWS_HEADLINE_ATTESTATION_REQUIRED = "true";
    await expect(
      ingestSignedComment(signed, {
        appId: "topnews",
        userId: "user-1",
        source: "api",
      }),
    ).rejects.toThrow("Invalid headline attestation");
    delete process.env.TOPNEWS_HEADLINE_ATTESTATION_REQUIRED;

    // 3. When secret IS set, reject bad/missing attestation and accept valid HMAC
    const secret = "super-secret-headline-hmac-key-2026";
    process.env.TOPNEWS_HEADLINE_ATTESTATION_SECRET = secret;
    await expect(
      ingestSignedComment(signed, {
        appId: "topnews",
        userId: "user-1",
        source: "api",
        headlineAttestation: "0".repeat(64),
      }),
    ).rejects.toThrow("Invalid headline attestation");

    const validAttestation = crypto
      .createHmac("sha256", secret)
      .update(`topnews-headline-v1:${signed.target.id}:${signed.author}`, "utf8")
      .digest("hex");

    // 4. Concurrent TOCTOU race hitting Postgres partial unique index P2002 maps cleanly
    prismaMocks.protocolComment.findFirst.mockResolvedValue(null);
    prismaMocks.protocolApp.findUnique.mockResolvedValue({ id: "topnews" });
    prismaMocks.user.findUnique.mockResolvedValue({
      humanityTier: 1,
      protocolReputationScore: 10,
      walletAddress: signed.author,
      privyDid: "did:privy:author",
    });
    prismaMocks.protocolComment.create.mockRejectedValue(
      Object.assign(new Error("Unique constraint failed"), {
        code: "P2002",
        meta: { target: "ProtocolComment_topnews_headline_root_uq" },
      }),
    );

    await expect(
      ingestSignedComment(signed, {
        appId: "topnews",
        userId: "user-1",
        source: "api",
        headlineAttestation: validAttestation,
      }),
    ).rejects.toThrow("Headline root comment already exists");
  });

  it("H-V3-7, M-V3-3 & M-V3-4: buildPoolTallyWitness excludes cross-session hidden deletes, widens DB window ±15m, excludes TopNews boards from domain pool, and revalidates blobs", async () => {
    const authorKp = nacl.sign.keyPair();
    const otherSessionKp = nacl.sign.keyPair();
    const epochStart = new Date("2026-12-25T08:00:00.000Z");
    const epochEnd = new Date("2026-12-26T08:00:00.000Z");

    const goodComment = makeSignedComment({
      kp: authorKp,
      target: { type: "url", id: "https://topnews.network/about" },
      created_at: "2026-12-25T08:05:00.000Z",
    });
    const goodId = sdkComputeContentAddressedCommentId(goodComment.signed);
    const goodCid = "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";
    const goodCidHash = sha256Hex(goodCid);

    // Cross-session deleted comment: hidden=true, deleted by OTHER session key
    const crossDelComment = makeSignedComment({
      kp: authorKp,
      target: { type: "url", id: "https://topnews.network/about" },
      body: "deleted via other session",
      created_at: "2026-12-25T09:00:00.000Z",
    });
    const crossDelId = sdkComputeContentAddressedCommentId(crossDelComment.signed);
    const crossCid = "bafybeicrosssessioncid000000000000000000000000000000000000000";
    const crossCidHash = sha256Hex(crossCid);
    const crossDelUnsigned = {
      protocol: "comment-protocol" as const,
      schema: "delete.v1" as const,
      author: encodeBase58(otherSessionKp.publicKey),
      comment_id: crossDelId,
      comment_cid_hash: crossCidHash,
      created_at: "2026-12-25T10:00:00.000Z",
      nonce: "del-cross-1",
      client: "topnews-web",
    };
    const crossDelSig = encodeBase58(
      nacl.sign.detached(
        new TextEncoder().encode(buildDeleteSignatureMessage(crossDelUnsigned)),
        otherSessionKp.secretKey,
      ),
    );

    // Same-key deleted comment: hidden=true, deleted by SAME author key (must be admitted WITH tombstone)
    const sameDelComment = makeSignedComment({
      kp: authorKp,
      target: { type: "url", id: "https://topnews.network/about" },
      body: "deleted via same key",
      created_at: "2026-12-25T09:30:00.000Z",
    });
    const sameDelId = sdkComputeContentAddressedCommentId(sameDelComment.signed);
    const sameCid = "bafybeisamesessioncid0000000000000000000000000000000000000000";
    const sameCidHash = sha256Hex(sameCid);
    const sameDelUnsigned = {
      protocol: "comment-protocol" as const,
      schema: "delete.v1" as const,
      author: goodComment.author,
      comment_id: sameDelId,
      comment_cid_hash: sameCidHash,
      created_at: "2026-12-25T10:05:00.000Z",
      nonce: "del-same-1",
      client: "topnews-web",
    };
    const sameDelSig = encodeBase58(
      nacl.sign.detached(
        new TextEncoder().encode(buildDeleteSignatureMessage(sameDelUnsigned)),
        authorKp.secretKey,
      ),
    );

    // TopNews board URL comment MUST be excluded from domain:topnews.network
    const boardComment = makeSignedComment({
      kp: authorKp,
      target: { type: "url", id: "https://topnews.network/crypto/item/999" },
      created_at: "2026-12-25T11:00:00.000Z",
    });
    const boardId = sdkComputeContentAddressedCommentId(boardComment.signed);
    const boardCid = "bafybeiboardcid0000000000000000000000000000000000000000000000";

    // Comment whose cached IPFS blob tampers protocol/schema MUST be skipped
    const tamperedBlobComment = makeSignedComment({
      kp: authorKp,
      target: { type: "url", id: "https://topnews.network/about" },
      body: "tampered blob",
      created_at: "2026-12-25T12:00:00.000Z",
    });
    const tamperedId = sdkComputeContentAddressedCommentId(tamperedBlobComment.signed);
    const tamperedCid = "bafybeitamperedblob00000000000000000000000000000000000000000";

    prismaMocks.protocolComment.findMany.mockResolvedValueOnce([
      {
        id: goodId,
        cid: goodCid,
        cidHash: goodCidHash,
        authorWallet: goodComment.author,
        targetType: "url",
        targetId: goodComment.signed.target.id,
        targetHash: goodComment.signed.target_hash,
        parentId: null,
        categoryTag: null,
        body: goodComment.signed.body,
        bodyFormat: "plain_text",
        createdAt: new Date("2026-12-25T08:05:00.000Z"),
        signedCreatedAt: goodComment.signed.created_at,
        nonce: goodComment.signed.nonce,
        client: goodComment.signed.client,
        signature: goodComment.signed.signature,
        hidden: false,
        authorDeletedAt: null,
        deletePayloadJson: null,
        votes: [],
      },
      {
        id: crossDelId,
        cid: crossCid,
        cidHash: crossCidHash,
        authorWallet: crossDelComment.author,
        targetType: "url",
        targetId: crossDelComment.signed.target.id,
        targetHash: crossDelComment.signed.target_hash,
        parentId: null,
        categoryTag: null,
        body: crossDelComment.signed.body,
        bodyFormat: "plain_text",
        createdAt: new Date("2026-12-25T09:00:00.000Z"),
        signedCreatedAt: crossDelComment.signed.created_at,
        nonce: crossDelComment.signed.nonce,
        client: crossDelComment.signed.client,
        signature: crossDelComment.signed.signature,
        hidden: true,
        authorDeletedAt: new Date("2026-12-25T10:00:00.000Z"),
        deletePayloadJson: JSON.stringify({ ...crossDelUnsigned, signature: crossDelSig }),
        votes: [],
      },
      {
        id: sameDelId,
        cid: sameCid,
        cidHash: sameCidHash,
        authorWallet: sameDelComment.author,
        targetType: "url",
        targetId: sameDelComment.signed.target.id,
        targetHash: sameDelComment.signed.target_hash,
        parentId: null,
        categoryTag: null,
        body: sameDelComment.signed.body,
        bodyFormat: "plain_text",
        createdAt: new Date("2026-12-25T09:30:00.000Z"),
        signedCreatedAt: sameDelComment.signed.created_at,
        nonce: sameDelComment.signed.nonce,
        client: sameDelComment.signed.client,
        signature: sameDelComment.signed.signature,
        hidden: true,
        authorDeletedAt: new Date("2026-12-25T10:05:00.000Z"),
        deletePayloadJson: JSON.stringify({ ...sameDelUnsigned, signature: sameDelSig }),
        votes: [],
      },
      {
        id: boardId,
        cid: boardCid,
        cidHash: sha256Hex(boardCid),
        authorWallet: boardComment.author,
        targetType: "url",
        targetId: boardComment.signed.target.id,
        targetHash: boardComment.signed.target_hash,
        parentId: null,
        categoryTag: "Crypto",
        body: boardComment.signed.body,
        bodyFormat: "plain_text",
        createdAt: new Date("2026-12-25T11:00:00.000Z"),
        signedCreatedAt: boardComment.signed.created_at,
        nonce: boardComment.signed.nonce,
        client: boardComment.signed.client,
        signature: boardComment.signed.signature,
        hidden: false,
        authorDeletedAt: null,
        deletePayloadJson: null,
        votes: [],
      },
      {
        id: tamperedId,
        cid: tamperedCid,
        cidHash: sha256Hex(tamperedCid),
        authorWallet: tamperedBlobComment.author,
        targetType: "url",
        targetId: tamperedBlobComment.signed.target.id,
        targetHash: tamperedBlobComment.signed.target_hash,
        parentId: null,
        categoryTag: null,
        body: tamperedBlobComment.signed.body,
        bodyFormat: "plain_text",
        createdAt: new Date("2026-12-25T12:00:00.000Z"),
        signedCreatedAt: tamperedBlobComment.signed.created_at,
        nonce: tamperedBlobComment.signed.nonce,
        client: tamperedBlobComment.signed.client,
        signature: tamperedBlobComment.signed.signature,
        hidden: false,
        authorDeletedAt: null,
        deletePayloadJson: null,
        votes: [],
      },
    ]);

    prismaMocks.protocolIpfsBlob.findMany.mockResolvedValueOnce([
      {
        cid: tamperedCid,
        json: JSON.stringify({
          protocol: "evil-protocol",
          schema: "comment.v1",
          created_at: tamperedBlobComment.signed.created_at,
        }),
      },
    ]);

    const witness = await buildPoolTallyWitness({
      epochDate: "2026-12-25",
      topicType: "domain",
      topicKey: "topnews.network",
      since: epochStart,
      until: epochEnd,
    });

    // Verify M-V3-4 ±15 min DB query widening
    const findManyArg = prismaMocks.protocolComment.findMany.mock.calls[0][0];
    const dateCond = findManyArg.where.AND[1].createdAt;
    expect(dateCond.gte.getTime()).toBe(epochStart.getTime() - 15 * 60_000);
    expect(dateCond.lt.getTime()).toBe(epochEnd.getTime() + 15 * 60_000);

    expect(witness).not.toBeNull();
    const commentIds = witness!.comments.map((c) => c.comment_id);
    expect(commentIds).toContain(goodId);
    expect(commentIds).toContain(sameDelId);
    expect(commentIds).not.toContain(crossDelId); // H-V3-7
    expect(commentIds).not.toContain(boardId); // M-V3-3
    expect(commentIds).not.toContain(tamperedId); // M-V3-3 blob revalidation
    expect(witness!.deletes.map((d) => d.comment_id)).toEqual([sameDelId]);
  });

  it("M-V3-1, L-V3-4 & L-V3-19: rejects port :0, strict TopNews segments/query/port, and honors legacy redirects", () => {
    expect(() =>
      makeSignedComment({
        target: { type: "url", id: "https://example.com:0/page" },
      }),
    ).toThrow(/port 0/i);
    const { signed: validBase } = makeSignedComment();
    const rawPortZero = {
      ...validBase,
      target: { type: "url" as const, id: "https://example.com:0/page" },
    };
    expect(parseCanonicalComment(rawPortZero)).toBeNull();

    // Port :0 and non-default ports on TopNews targets rejected
    expect(categoryTagFromTargetId("https://topnews.network:0/crypto/item/1")).toBeNull();
    expect(categoryTagFromTargetId("https://topnews.network:8080/crypto/item/1")).toBeNull();
    expect(parseTopNewsTargetUrl("https://topnews.network:0/crypto/item/1")).toBeNull();
    expect(parseTopNewsTargetUrl("https://topnews.network:8080/crypto/item/1")).toBeNull();

    // L-V3-4: strict segment count & no query string
    expect(parseTopNewsTargetUrl("https://topnews.network/crypto/item/123?foo=bar")).toBeNull();
    expect(parseTopNewsTargetUrl("https://topnews.network/crypto/item/123/extra")).toBeNull();
    expect(parseTopNewsTargetUrl("https://topnews.network/crypto/extra/item/123")).toBeNull();
    expect(parseTopNewsTargetUrl("https://topnews.network/denizen/item/123")).toBeNull();
    expect(parseTopNewsTargetUrl("https://topnews.network/degen/item/123/extra")).toBeNull();

    // Valid canonical + legacy paths
    expect(parseTopNewsTargetUrl("https://topnews.network/crypto/item/123")).toEqual({
      boardSlug: "crypto",
      categoryTag: "Crypto",
      kind: "item",
      itemId: "123",
    });
    expect(parseTopNewsTargetUrl("https://topnews.network/degen/item/123")).toEqual({
      boardSlug: "degen",
      categoryTag: "degen",
      kind: "item",
      itemId: "123",
    });
    expect(parseTopNewsTargetUrl("https://topnews.network/degen/degen/item/123")).toEqual({
      boardSlug: "degen",
      categoryTag: "degen",
      kind: "item",
      itemId: "123",
    });

    // L-V3-19: legacy redirect paths
    expect(parseTopNewsTargetUrl("https://topnews.network/denizen/lo-fi-music/item/5")).toEqual({
      boardSlug: "health-and-fitness",
      categoryTag: "health-and-fitness",
      kind: "item",
      itemId: "5",
    });
    expect(parseTopNewsTargetUrl("https://topnews.network/degen/psychedelics/item/8")).toEqual({
      boardSlug: "psychedelia",
      categoryTag: "psychedelia",
      kind: "item",
      itemId: "8",
    });
    expect(resolveTopNewsBoardInfo("lo-fi-music")?.slug).toBe("health-and-fitness");
    expect(resolveTopNewsBoardInfo("psychedelics")?.slug).toBe("psychedelia");
  });

  it("M-V3-5 & L-V3-18: indexer/src/crypto.mjs enforces Gregorian dates, normalized target.id, HEX_32_RE, and Merkle depth cap <= 64", () => {
    expect(indexerCrypto.parseStrictRfc3339Utc("2026-02-30T10:00:00Z")).toBeNull();
    expect(indexerCrypto.parseStrictRfc3339Utc("2026-02-29T10:00:00Z")).toBeNull();
    expect(indexerCrypto.parseStrictRfc3339Utc("2023-12-31T23:59:59Z")).toBeNull();
    expect(indexerCrypto.parseStrictRfc3339Utc("2028-02-29T10:00:00Z")).not.toBeNull();

    // Unnormalized target.id (uppercase host) MUST be rejected by verifyCanonicalComment
    const kp = nacl.sign.keyPair();
    const author = encodeBase58(kp.publicKey);
    const rawTarget = "https://EXAMPLE.COM/Post/";
    const targetHashVal = indexerCrypto.computeTargetHash("url", rawTarget);
    const body = "hello";
    const created_at = "2026-12-26T10:00:00.000Z";
    const nonce = "idx-1";
    const client = "test";
    const msg = [
      "COMMENT_PROTOCOL_COMMENT_V1",
      "comment.v1",
      author,
      targetHashVal,
      "",
      indexerCrypto.sha256Hex(body),
      created_at,
      nonce,
      client,
    ].join("\n");
    const sig = encodeBase58(nacl.sign.detached(new TextEncoder().encode(msg), kp.secretKey));
    expect(
      indexerCrypto.verifyCanonicalComment({
        protocol: "comment-protocol",
        schema: "comment.v1",
        author,
        target: { type: "url", id: rawTarget },
        target_hash: targetHashVal,
        parent: null,
        body,
        created_at,
        nonce,
        client,
        signature: sig,
      }),
    ).toBe(false);

    // Non-hex comment_cid_hash rejected in verifyCanonicalVote / verifyCanonicalDelete
    expect(
      indexerCrypto.verifyCanonicalVote({
        protocol: "comment-protocol",
        schema: "vote.v1",
        voter: author,
        comment_id: "a".repeat(64),
        comment_cid_hash: "not-a-64-hex-hash",
        value: 1,
        created_at,
        nonce,
        client,
        signature: sig,
      }),
    ).toBe(false);

    expect(
      indexerCrypto.verifyCanonicalDelete({
        protocol: "comment-protocol",
        schema: "delete.v1",
        author,
        comment_id: "a".repeat(64),
        comment_cid_hash: "not-a-64-hex-hash",
        created_at,
        nonce,
        client,
        signature: sig,
      }),
    ).toBe(false);

    expect(
      indexerCrypto.verifyCanonicalModeration({
        protocol: "comment-protocol",
        schema: "moderation.v1",
        moderator: author,
        comment_id: "a".repeat(64),
        action: "hide",
        note_hash: "not-hex",
        created_at,
        nonce,
        client,
        signature: sig,
      }),
    ).toBe(false);

    // L-V3-18: Merkle proof depth cap > 64 rejected
    const leaf = "a".repeat(64);
    const overDeepProof = Array.from({ length: 65 }, () => "b".repeat(64));
    expect(indexerCrypto.verifyMerkleProof(leaf, 0, overDeepProof, "c".repeat(64))).toBe(false);
  });

  it("L-V3-1: voteProtocolComment checks Privy ownership for synthetic did:solana:force:* authors", async () => {
    const authorWallet = encodeBase58(nacl.sign.keyPair().publicKey);
    prismaMocks.protocolComment.findUnique.mockResolvedValueOnce({
      id: "cmt_forced_1",
      hidden: false,
      authorDeletedAt: null,
      userId: "synthetic-force-user",
      authorWallet,
      cidHash: "a".repeat(64),
      user: { privyDid: `did:solana:force:${authorWallet}` },
    });
    prismaMocks.user.findUnique.mockResolvedValueOnce({
      id: "real-privy-user",
      walletAddress: null,
      privyDid: "did:privy:real-owner",
    });
    privyMocks.verifyPrivyUserOwnsSolanaWallet.mockResolvedValueOnce(true);

    await expect(voteProtocolComment("cmt_forced_1", "real-privy-user", "up")).rejects.toThrow(
      "Cannot vote on your own comment",
    );
    expect(privyMocks.verifyPrivyUserOwnsSolanaWallet).toHaveBeenCalledWith(
      "did:privy:real-owner",
      authorWallet,
    );
  });

  it("L-V3-5: parseAndVerifyTallyJournal verifies canonical 1,989-byte journal and rejects tampered metadata", () => {
    const kp1 = nacl.sign.keyPair();
    const topicHash = computeTopicHash("domain", "example.com");
    const dailyVoteRoot = Buffer.alloc(32, 0x22);
    const journalHex = encodeCanonicalJournalHex({
      epochYyyymmdd: 20261225,
      poolTopicHash: topicHash,
      dailyVoteRoot,
      winners: [
        {
          solanaPubkey: kp1.publicKey,
          evmAddress: Buffer.alloc(20, 0xab),
          score: BigInt(15),
          commentCount: 3,
        },
      ],
    });

    const decoded = parseAndVerifyTallyJournal(journalHex, {
      epochDate: "2026-12-25",
      poolTopicHash: topicHash,
      reportedEpochDate: "2026-12-25",
      reportedDailyVoteRoot: dailyVoteRoot.toString("hex"),
      reportedWinnerCount: 1,
    });
    expect(decoded.epochYyyymmdd).toBe(20261225);
    expect(decoded.winnerCount).toBe(1);
    expect(decoded.winners[0].wallet).toBe(encodeBase58(kp1.publicKey));
    expect(decoded.winners[0].evmAddress).toBe(`0x${"ab".repeat(20)}`);
    expect(decoded.winners[0].score).toBe(BigInt(15));
    expect(decoded.winners[0].commentCount).toBe(3);

    // Rejects mismatched epochDate
    expect(() =>
      parseAndVerifyTallyJournal(journalHex, {
        epochDate: "2026-12-24",
        poolTopicHash: topicHash,
      }),
    ).toThrow(/epochDate mismatch/);

    // Rejects mismatched pool_topic_hash
    expect(() =>
      parseAndVerifyTallyJournal(journalHex, {
        epochDate: "2026-12-25",
        poolTopicHash: Buffer.alloc(32, 0xff),
      }),
    ).toThrow(/pool_topic_hash mismatch/);

    // Rejects tampered reported dailyVoteRoot
    expect(() =>
      parseAndVerifyTallyJournal(journalHex, {
        epochDate: "2026-12-25",
        poolTopicHash: topicHash,
        reportedDailyVoteRoot: "0".repeat(64),
      }),
    ).toThrow(/dailyVoteRoot mismatch/);

    // Rejects tampered reported winnerCount
    expect(() =>
      parseAndVerifyTallyJournal(journalHex, {
        epochDate: "2026-12-25",
        poolTopicHash: topicHash,
        reportedWinnerCount: 2,
      }),
    ).toThrow(/winnerCount mismatch/);

    // Rejects non-zero trailing bytes
    const dirtyBuf = Buffer.from(journalHex, "hex");
    dirtyBuf[JOURNAL_TOTAL_LEN - 1] = 1;
    expect(() =>
      parseAndVerifyTallyJournal(dirtyBuf.toString("hex"), {
        epochDate: "2026-12-25",
        poolTopicHash: topicHash,
      }),
    ).toThrow(/Non-zero trailing bytes/);
  });
});
