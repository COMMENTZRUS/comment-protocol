import crypto from "node:crypto";
import { Keypair } from "@solana/web3.js";
import bs58 from "bs58";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockPrisma = vi.hoisted(() => ({
  protocolComment: {
    findMany: vi.fn(),
    updateMany: vi.fn(),
  },
  protocolCommentVote: {
    findMany: vi.fn(),
    updateMany: vi.fn(),
  },
  protocolModerationAction: {
    findMany: vi.fn(),
    updateMany: vi.fn(),
  },
  protocolIpfsBlob: {
    findMany: vi.fn(async () => [] as unknown[]),
  },
  protocolBatch: {
    upsert: vi.fn(),
    findMany: vi.fn(async () => [] as unknown[]),
  },
  protocolActionBatch: {
    upsert: vi.fn(),
    findMany: vi.fn(async () => [] as unknown[]),
  },
  $queryRaw: vi.fn(),
  $executeRaw: vi.fn(),
  $transaction: vi.fn(),
}));

const mockPrivyWallets = vi.hoisted(() => ({
  getPrivySolanaServerWallet: vi.fn(),
  signAndSendSolanaTxViaPrivy: vi.fn(),
}));

const mockSolanaRpc = vi.hoisted(() => ({
  createSolanaConnection: vi.fn(() => ({
    rpcEndpoint: "https://mock-rpc.test",
    getSlot: vi.fn(async () => 320_000_001),
  })),
  redactRpcError: vi.fn((err: unknown) =>
    err instanceof Error ? err.message : String(err),
  ),
}));

const mockArweave = vi.hoisted(() => ({
  uploadJsonToArweave: vi.fn(async () => ({
    arweaveTxId: "ArTx111111111111111111111111111111111111111",
    url: "https://arweave.net/ArTx111111111111111111111111111111111111111",
    byteLength: 256,
  })),
}));

const mockForceInclude = vi.hoisted(() => ({
  getForceIncludeInboxAddress: vi.fn(() => Keypair.generate().publicKey.toBase58()),
  scanRecentForceIncludeMemos: vi.fn(async () => ({
    scanned: 0,
    ingestedComments: 0,
    ingestedVotes: 0,
  })),
}));

vi.mock("@/lib/prisma", () => ({ prisma: mockPrisma }));
vi.mock("@/lib/privy-server-wallets", () => mockPrivyWallets);
vi.mock("@/lib/protocol/rpc", () => mockSolanaRpc);
vi.mock("@/lib/protocol/arweave", () => mockArweave);
vi.mock("@/lib/protocol/force-include", () => mockForceInclude);

import {
  buildSignatureMessage,
  buildUnsignedComment,
  computeContentAddressedCommentId,
} from "@/lib/protocol/canonical-comment";
import type { CanonicalActionV1 } from "@/lib/protocol/canonical-action";
import { leafHashForAction } from "@/lib/protocol/canonical-action";
import * as ipfs from "@/lib/protocol/ipfs";
import {
  batchIdFromCommentIds,
  buildMerkleTree,
  leafHashForComment,
} from "@/lib/protocol/merkle";
import {
  MAX_ACTION_BATCH_LEAVES,
  MAX_BATCH_MANIFEST_BYTES,
  chunkActionsByBundleByteBudget,
  processPendingActionBatches,
  processPendingCommitsWithDetails,
  reconcileStrandedCommittingActions,
  reconcileStrandedCommittingComments,
  type QueuedActionItem,
} from "@/lib/protocol/committer";
import {
  GET as cronCommitterGet,
  POST as cronCommitterPost,
} from "@/app/api/cron/committer/route";

const ED25519_PKCS8_PREFIX = Buffer.from(
  "302e020100300506032b657004220420",
  "hex",
);

function signBytes(payload: string, kp: Keypair): string {
  const seed = Buffer.from(kp.secretKey.slice(0, 32));
  const privateKey = crypto.createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]),
    format: "der",
    type: "pkcs8",
  });
  return bs58.encode(crypto.sign(null, Buffer.from(payload, "utf8"), privateKey));
}

function makePendingCommentRow(kp: Keypair, idx: number, appId = "topnews") {
  const createdAt = "2026-12-29T10:00:00.000Z";
  const unsigned = buildUnsignedComment({
    author: kp.publicKey.toBase58(),
    target: { type: "url", id: `https://example.com/item/${idx}` },
    parent: null,
    body: `Comment protocol test comment #${idx}`,
    body_format: "plain_text",
    created_at: createdAt,
    nonce: `nonce_h5_${idx}`,
    client: "web:test",
  });
  const sig = signBytes(buildSignatureMessage(unsigned), kp);
  const signed = { ...unsigned, signature: sig };
  const id = computeContentAddressedCommentId(signed);
  const { cid, cidHash } = ipfs.computeLocalCommentCid(signed);

  return {
    id,
    appId,
    targetType: signed.target.type,
    targetId: signed.target.id,
    targetHash: signed.target_hash,
    parentId: null,
    cidHash,
    authorWallet: signed.author,
    cid,
    body: signed.body,
    bodyFormat: signed.body_format,
    signature: signed.signature,
    nonce: signed.nonce,
    client: signed.client,
    commentKind: "human",
    agentDid: null,
    signedCreatedAt: signed.created_at,
    canonicalExtrasJson: null,
    arweaveTxId: null,
    createdAt: new Date(createdAt),
  };
}

function makeVoteAction(kp: Keypair, idx: number, pad = ""): QueuedActionItem {
  const payload = {
    protocol: "comment-protocol" as const,
    schema: "vote.v1" as const,
    voter: kp.publicKey.toBase58(),
    comment_id: `comment_${idx}_${pad}`,
    value: 1 as const,
    created_at: "2026-12-29T10:00:00.000Z",
    nonce: `vote_nonce_${idx}`,
    client: "web:test",
    signature: `sig_vote_${idx}`,
  } as unknown as CanonicalActionV1;

  return {
    kind: "vote",
    rowId: `vote_row_${String(idx).padStart(4, "0")}`,
    appId: "topnews",
    signature: `sig_vote_${idx}`,
    payload,
  };
}

describe("2026-12-29 Audit L1 Remediation — Committer (H-5, M-15, L-11.2)", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.clearAllMocks();
    process.env = { ...originalEnv };
    delete process.env.COMMITTER_KEYPAIR;
    mockPrivyWallets.getPrivySolanaServerWallet.mockReturnValue({
      id: "privy_wallet_1",
      address: Keypair.generate().publicKey.toBase58(),
    });
    mockPrisma.protocolIpfsBlob.findMany.mockResolvedValue([]);
    mockPrisma.protocolBatch.findMany.mockResolvedValue([]);
    mockPrisma.protocolActionBatch.findMany.mockResolvedValue([]);
    mockPrisma.protocolComment.findMany.mockResolvedValue([]);
    mockPrisma.protocolCommentVote.findMany.mockResolvedValue([]);
    mockPrisma.protocolModerationAction.findMany.mockResolvedValue([]);
    mockPrisma.protocolComment.updateMany.mockResolvedValue({ count: 0 });
    mockPrisma.protocolCommentVote.updateMany.mockResolvedValue({ count: 0 });
    mockPrisma.protocolModerationAction.updateMany.mockResolvedValue({ count: 0 });
    vi.spyOn(ipfs, "pinJsonObject").mockResolvedValue({
      cid: "QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG",
      cidHash: "a".repeat(64),
      uri: "ipfs://QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG",
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.env = { ...originalEnv };
  });

  it("H-5 (comments): NEVER resets 'committing' rows back to 'pending' if post-confirm DB transaction fails after Solana anchor", async () => {
    const kp = Keypair.generate();
    const row = makePendingCommentRow(kp, 1);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});

    // 1st protocolComment.findMany = reconcileStrandedCommittingComments (none)
    // 2nd protocolComment.findMany = pending comments
    // 3rd+ = action deletes (none)
    mockPrisma.protocolComment.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([row])
      .mockResolvedValue([]);
    mockPrisma.$queryRaw.mockResolvedValueOnce([{ id: row.id }]);
    mockPrivyWallets.signAndSendSolanaTxViaPrivy.mockResolvedValueOnce(
      "5ConfirmedCommentMemoSig111111111111111111111",
    );
    mockPrisma.protocolBatch.upsert.mockResolvedValueOnce({ id: "batch_db_1" });
    mockPrisma.$transaction.mockRejectedValue(new Error("Neon connection reset"));

    const res = await processPendingCommitsWithDetails(10);

    expect(res.batches).toHaveLength(1);
    expect(res.batches[0]).toMatchObject({
      appId: "topnews",
      status: "failed",
      commitTxSignature: "5ConfirmedCommentMemoSig111111111111111111111",
    });
    // ProtocolBatch WAS persisted before bulk comment commit failed
    expect(mockPrisma.protocolBatch.upsert).toHaveBeenCalledTimes(1);
    // Bounded retries ran 3 times on $transaction
    expect(mockPrisma.$transaction).toHaveBeenCalledTimes(3);

    // CRITICAL H-5 invariant: NEVER reset the anchored row back to "pending"!
    const resetCallsForRow = mockPrisma.protocolComment.updateMany.mock.calls.filter(
      ([arg]) =>
        arg?.where?.id?.in?.includes(row.id) &&
        arg?.data?.commitmentStatus === "pending",
    );
    expect(resetCallsForRow).toHaveLength(0);

    expect(errSpy).toHaveBeenCalledWith(
      expect.stringContaining("post-confirm DB persistence failed"),
      expect.stringContaining('"alert":"committer_post_anchor_persist_failed"'),
    );
  });

  it("H-5 (comments): retries transient post-confirm DB error and succeeds without re-anchoring", async () => {
    const kp = Keypair.generate();
    const row = makePendingCommentRow(kp, 2);
    vi.spyOn(console, "warn").mockImplementation(() => {});

    mockPrisma.protocolComment.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([row])
      .mockResolvedValue([]);
    mockPrisma.$queryRaw.mockResolvedValueOnce([{ id: row.id }]);
    mockPrivyWallets.signAndSendSolanaTxViaPrivy.mockResolvedValueOnce(
      "5ConfirmedCommentRetrySig22222222222222222222",
    );
    mockPrisma.protocolBatch.upsert.mockResolvedValueOnce({ id: "batch_db_2" });
    mockPrisma.$transaction
      .mockRejectedValueOnce(new Error("transient serialization failure"))
      .mockImplementationOnce(async (fn: (tx: typeof mockPrisma) => Promise<void>) =>
        fn({ ...mockPrisma, $executeRaw: vi.fn(async () => 1) } as unknown as typeof mockPrisma),
      );

    const res = await processPendingCommitsWithDetails(10);

    expect(res.processed).toBe(1);
    expect(res.batches[0]).toMatchObject({
      status: "committed",
      commitTxSignature: "5ConfirmedCommentRetrySig22222222222222222222",
    });
    expect(mockPrivyWallets.signAndSendSolanaTxViaPrivy).toHaveBeenCalledTimes(1);
    expect(mockPrisma.$transaction).toHaveBeenCalledTimes(2);
  });

  it("H-5 (reconcile comments): reconciles stranded 'committing' comments against persisted ProtocolBatch and protects them from stale-lock reset", async () => {
    const kp = Keypair.generate();
    const row = makePendingCommentRow(kp, 3);
    const claimTs = new Date(Date.now() - 20 * 60_000); // >15m old (stale!)
    const onChainBatchId = batchIdFromCommentIds([row.id]);
    const leafBuf = leafHashForComment({
      id: row.id,
      appId: row.appId,
      targetHash: row.targetHash,
      cidHash: row.cidHash,
      author: row.authorWallet,
    });
    const merkleRoot = buildMerkleTree([leafBuf]).root.toString("hex");
    vi.spyOn(console, "warn").mockImplementation(() => {});

    mockPrisma.protocolComment.findMany.mockResolvedValueOnce([
      {
        id: row.id,
        appId: row.appId,
        targetHash: row.targetHash,
        cidHash: row.cidHash,
        authorWallet: row.authorWallet,
        arweaveTxId: null,
        committingAt: claimTs,
        createdAt: claimTs,
      },
    ]);
    mockPrisma.protocolBatch.findMany.mockResolvedValueOnce([
      {
        id: "batch_persisted_1",
        appId: row.appId,
        onChainBatchId,
        merkleRoot,
        arweaveTxId: "ArTx111111111111111111111111111111111111111",
        leafCount: 1,
        commitTxSignature: "5AlreadyAnchoredSig33333333333333333333333333",
        solanaBatchPubkey: "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr",
        onChainSlot: BigInt(320_000_050),
      },
    ]);
    const txExecSpy = vi.fn(async () => 1);
    mockPrisma.$transaction.mockImplementationOnce(
      async (fn: (tx: typeof mockPrisma) => Promise<void>) =>
        fn({ ...mockPrisma, $executeRaw: txExecSpy } as unknown as typeof mockPrisma),
    );

    const rec = await reconcileStrandedCommittingComments();
    expect(rec.reconciled).toBe(1);
    expect(rec.protectedIds.has(row.id)).toBe(true);
    expect(txExecSpy).toHaveBeenCalledTimes(1);
    expect(mockPrivyWallets.signAndSendSolanaTxViaPrivy).not.toHaveBeenCalled();
  });

  it("H-5 (actions): NEVER resets 'committing' action rows to 'pending' on post-confirm DB failure and reconciles stranded actions safely", async () => {
    const kp = Keypair.generate();
    const action = makeVoteAction(kp, 1);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});

    // 1st protocolCommentVote.findMany = reconcileStrandedCommittingActions (none)
    // 2nd = pendingVotes
    mockPrisma.protocolCommentVote.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          id: action.rowId,
          signature: action.signature,
          signedPayloadJson: JSON.stringify(action.payload),
          comment: { appId: action.appId },
        },
      ]);
    mockPrisma.$queryRaw.mockResolvedValueOnce([{ id: action.rowId }]);
    mockPrivyWallets.signAndSendSolanaTxViaPrivy.mockResolvedValueOnce(
      "5ConfirmedActionMemoSig4444444444444444444444",
    );
    mockPrisma.protocolActionBatch.upsert.mockResolvedValueOnce({ id: "abatch_1" });
    mockPrisma.$transaction.mockRejectedValue(new Error("DB timeout during action commit"));

    const res = await processPendingActionBatches(50);

    expect(res.batches).toHaveLength(1);
    expect(res.batches[0]).toMatchObject({
      appId: "topnews",
      status: "failed",
      commitTxSignature: "5ConfirmedActionMemoSig4444444444444444444444",
    });
    expect(mockPrisma.protocolActionBatch.upsert).toHaveBeenCalledTimes(1);
    expect(mockPrisma.$transaction).toHaveBeenCalledTimes(3);

    // NEVER reset anchored vote back to "pending"
    const voteResetCalls = mockPrisma.protocolCommentVote.updateMany.mock.calls.filter(
      ([arg]) =>
        arg?.where?.id?.in?.includes(action.rowId) &&
        arg?.data?.commitmentStatus === "pending",
    );
    expect(voteResetCalls).toHaveLength(0);
    expect(errSpy).toHaveBeenCalledWith(
      expect.stringContaining("post-confirm DB persistence failed after action"),
      expect.stringContaining('"batchType":"action"'),
    );

    // Now simulate next cron run reconciling the stranded action row against persisted ProtocolActionBatch
    vi.clearAllMocks();
    const leafBuf = leafHashForAction(action.payload);
    const merkleRoot = buildMerkleTree([leafBuf]).root.toString("hex");
    const onChainBatchId = batchIdFromCommentIds([
      `${action.kind}:${action.rowId}:${leafBuf.toString("hex")}`,
    ]);
    mockPrisma.protocolCommentVote.findMany.mockResolvedValueOnce([
      {
        id: action.rowId,
        signature: action.signature,
        signedPayloadJson: JSON.stringify(action.payload),
        comment: { appId: action.appId },
      },
    ]);
    mockPrisma.protocolComment.findMany.mockResolvedValueOnce([]);
    mockPrisma.protocolModerationAction.findMany.mockResolvedValueOnce([]);
    mockPrisma.protocolActionBatch.findMany.mockResolvedValueOnce([
      {
        id: "abatch_1",
        appId: action.appId,
        onChainBatchId,
        merkleRoot,
        actionCount: 1,
        commitTxSignature: "5ConfirmedActionMemoSig4444444444444444444444",
      },
    ]);
    const txExecSpy = vi.fn(async () => 1);
    mockPrisma.$transaction.mockImplementationOnce(
      async (fn: (tx: typeof mockPrisma) => Promise<void>) =>
        fn({ ...mockPrisma, $executeRaw: txExecSpy } as unknown as typeof mockPrisma),
    );

    const rec = await reconcileStrandedCommittingActions();
    expect(rec.reconciled).toBe(1);
    expect(rec.protectedVoteIds.has(action.rowId)).toBe(true);
    expect(txExecSpy).toHaveBeenCalledTimes(1);
  });

  it("M-15: chunkActionsByBundleByteBudget enforces 1.5 MiB byte budget AND 1,000-leaf cap, and processPendingActionBatches splits large action batches", async () => {
    const kp = Keypair.generate();

    // 1. Leaf cap (1,250 tiny actions -> 2 chunks: 1,000 + 250)
    const manySmall = Array.from({ length: 1250 }, (_, i) => makeVoteAction(kp, i));
    const leafChunks = chunkActionsByBundleByteBudget(
      manySmall,
      MAX_BATCH_MANIFEST_BYTES,
      MAX_ACTION_BATCH_LEAVES,
    );
    expect(leafChunks.map((c) => c.length)).toEqual([1000, 250]);

    // 2. Byte budget (500 actions of ~4.5 KiB each -> > 2 MiB combined, must split <= 1.5 MiB each)
    const bigPad = "x".repeat(4_200);
    const largeActions = Array.from({ length: 500 }, (_, i) =>
      makeVoteAction(kp, i, bigPad),
    );
    const byteChunks = chunkActionsByBundleByteBudget(
      largeActions,
      MAX_BATCH_MANIFEST_BYTES,
      MAX_ACTION_BATCH_LEAVES,
    );
    expect(byteChunks.length).toBeGreaterThan(1);
    expect(byteChunks.reduce((sum, c) => sum + c.length, 0)).toBe(500);
    for (const chunk of byteChunks) {
      expect(chunk.length).toBeLessThanOrEqual(MAX_ACTION_BATCH_LEAVES);
      const serializedBytes = Buffer.byteLength(
        JSON.stringify({
          version: 1,
          schema: "comment-protocol-action-batch.v1",
          anchor: "solana-memo-v2",
          appId: "topnews",
          onChainBatchId: "1234567890",
          merkleRoot: "a".repeat(64),
          actionCount: chunk.length,
          leaves: chunk.map((item, leafIndex) => ({
            leafIndex,
            leafHash: "b".repeat(64),
            kind: item.kind,
            action: item.payload,
          })),
        }),
        "utf8",
      );
      expect(serializedBytes).toBeLessThanOrEqual(MAX_BATCH_MANIFEST_BYTES);
    }

    // 3. End-to-end processPendingActionBatches splits into multiple anchored batches
    mockPrisma.protocolCommentVote.findMany
      .mockResolvedValueOnce([]) // reconcile
      .mockResolvedValueOnce(
        largeActions.map((a) => ({
          id: a.rowId,
          signature: a.signature,
          signedPayloadJson: JSON.stringify(a.payload),
          comment: { appId: a.appId },
        })),
      );
    mockPrisma.$queryRaw.mockResolvedValueOnce(
      largeActions.map((a) => ({ id: a.rowId })),
    );
    mockPrivyWallets.signAndSendSolanaTxViaPrivy.mockResolvedValue(
      "5ActionChunkSig111111111111111111111111111111",
    );
    mockPrisma.protocolActionBatch.upsert.mockResolvedValue({ id: "abatch_chunk" });
    mockPrisma.$transaction.mockImplementation(
      async (fn: (tx: typeof mockPrisma) => Promise<void>) =>
        fn({ ...mockPrisma, $executeRaw: vi.fn(async () => 1) } as unknown as typeof mockPrisma),
    );

    const runRes = await processPendingActionBatches(2000);
    expect(runRes.processed).toBe(500);
    expect(runRes.batches.length).toBe(byteChunks.length);
    expect(runRes.batches.every((b) => b.status === "committed")).toBe(true);
    expect(mockPrivyWallets.signAndSendSolanaTxViaPrivy).toHaveBeenCalledTimes(
      byteChunks.length,
    );
  });

  it("L-11.2: /api/cron/committer exports POST === GET and accepts authenticated POST requests", async () => {
    expect(cronCommitterPost).toBe(cronCommitterGet);
    process.env.CRON_SECRET = "cron-secret-committer-post-test-12345";

    const req = new Request("https://www.commentprotocol.com/api/cron/committer", {
      method: "POST",
      headers: { Authorization: "Bearer cron-secret-committer-post-test-12345" },
    });
    const res = await cronCommitterPost(req);
    expect(res.status).toBe(200);
    const json = (await res.json()) as { processed: number; actionsProcessed: number };
    expect(json.processed).toBe(0);
    expect(json.actionsProcessed).toBe(0);
  });
});
