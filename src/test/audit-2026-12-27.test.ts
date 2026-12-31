import fs from "node:fs";
import path from "node:path";
import nacl from "tweetnacl";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encodeBase58 } from "@commentzrus/protocol-sdk";
import { Keypair } from "@solana/web3.js";

const mocks = vi.hoisted(() => ({
  prisma: {
    $transaction: vi.fn(),
    $executeRaw: vi.fn(),
    user: {
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
    protocolApp: {
      findUnique: vi.fn(),
    },
    protocolComment: {
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn(),
      update: vi.fn(),
      count: vi.fn(),
      groupBy: vi.fn(),
    },
    protocolCommentVote: {
      findMany: vi.fn(),
      findFirst: vi.fn(),
    },
    protocolCommentTip: {
      findMany: vi.fn(),
      aggregate: vi.fn(),
    },
    protocolCommunityNote: {
      count: vi.fn(),
      findFirst: vi.fn(),
    },
    protocolStakedClaim: {
      findFirst: vi.fn(),
    },
    protocolReport: {
      count: vi.fn(),
    },
    protocolIpfsBlob: {
      findUnique: vi.fn(),
      upsert: vi.fn(),
    },
    domain: {
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      findUniqueOrThrow: vi.fn(),
      create: vi.fn(),
      updateMany: vi.fn(),
    },
    comment: {
      findMany: vi.fn(async () => []),
    },
    rewardPool: {
      upsert: vi.fn(),
    },
    prizePool: {
      findUnique: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
    },
    prizePoolDonation: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
    },
    prizePoolDistribution: {
      findUnique: vi.fn(),
      findMany: vi.fn(),
    },
    prizePoolEarning: {
      groupBy: vi.fn(),
      aggregate: vi.fn(),
      findMany: vi.fn(),
      findFirst: vi.fn(),
    },
    userWalletLedger: {
      findUnique: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
    },
    userWithdrawalRequest: {
      create: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
      findFirst: vi.fn(),
    },
    protocolRevenueEvent: {
      findUnique: vi.fn(),
      create: vi.fn(),
    },
  },
  getAuthedDbUser: vi.fn(),
  getAuthedPrivyUser: vi.fn(),
  verifyPrivyUserOwnsSolanaWallet: vi.fn(),
  fetchPrivyUserAccountsStrict: vi.fn(),
  checkSolanaUsdcAtaExists: vi.fn(),
  sendSolanaUsdcFromPrivyServerWallet: vi.fn(),
  sendEthUsdcFromPrivyServerWallet: vi.fn(),
  checkRateLimit: vi.fn(),
  solanaRpc: vi.fn(),
  jsonRpcPost: vi.fn(),
  computeUserBadges: vi.fn(),
  invalidateUserBadgeCache: vi.fn(),
  invalidateUserBadgeCacheAsync: vi.fn(async () => {}),
  completeHumanityVerification: vi.fn(),
  verifyGitcoinPassportForUser: vi.fn(),
  getHumanVerificationStatus: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({ prisma: mocks.prisma }));
vi.mock("@/lib/auth-user", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth-user")>();
  return {
    ...actual,
    getAuthedDbUser: mocks.getAuthedDbUser,
    getAuthedPrivyUser: mocks.getAuthedPrivyUser,
    getAuthedDbUserWithMeta: vi.fn(),
  };
});
vi.mock("@/lib/privy", () => ({
  verifyPrivyUserOwnsSolanaWallet: mocks.verifyPrivyUserOwnsSolanaWallet,
  fetchPrivyUserAccountsStrict: mocks.fetchPrivyUserAccountsStrict,
  getPrivyUserEthWallets: vi.fn(async () => []),
  getPrivyUserSolanaWallets: vi.fn(async () => []),
}));
vi.mock("@/lib/privy-server-wallets", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/privy-server-wallets")>();
  return {
    ...actual,
    checkSolanaUsdcAtaExists: mocks.checkSolanaUsdcAtaExists,
    sendSolanaUsdcFromPrivyServerWallet: mocks.sendSolanaUsdcFromPrivyServerWallet,
    sendEthUsdcFromPrivyServerWallet: mocks.sendEthUsdcFromPrivyServerWallet,
    verifyPrivyUserOwnsEthWallet: vi.fn(async () => false),
    getPrivySolanaServerWallet: vi.fn(() => null),
    getPrivyEthServerWallet: vi.fn(() => null),
    signAndSendSolanaTxViaPrivy: vi.fn(),
  };
});
vi.mock("@/lib/rate-limit", () => ({
  checkRateLimit: mocks.checkRateLimit,
  getClientIp: vi.fn(() => "127.0.0.1"),
  rateLimitResponse: vi.fn(
    (retryAfter: number, extraHeaders?: HeadersInit) =>
      new Response(JSON.stringify({ error: "Too many requests", retryAfter }), {
        status: 429,
        headers: { "Content-Type": "application/json", ...(extraHeaders as Record<string, string>) },
      }),
  ),
}));
vi.mock("@/lib/solana-json-rpc", () => ({
  solanaRpc: mocks.solanaRpc,
  jsonRpcPost: mocks.jsonRpcPost,
  getSolanaRpcUrl: vi.fn(() => "https://rpc.example.com"),
}));
vi.mock("@/lib/badges", () => ({
  computeUserBadges: mocks.computeUserBadges,
  computeAuthorBadgeSummariesBatch: vi.fn(async () => new Map()),
  invalidateUserBadgeCache: mocks.invalidateUserBadgeCache,
  invalidateUserBadgeCacheAsync: mocks.invalidateUserBadgeCacheAsync,
  microUsdcToUsdc: (micro: bigint | null | undefined) => Number(micro ?? BigInt(0)) / 1_000_000,
  toEarnedEmojiBadges: vi.fn(() => []),
}));
vi.mock("@/lib/poh/humanity-protocol", () => ({
  completeHumanityVerification: mocks.completeHumanityVerification,
  hasActiveHumanityVerification: vi.fn(() => false),
  HumanityError: class HumanityError extends Error {
    statusCode = 400;
    code?: string;
    details?: Record<string, unknown>;
  },
}));
vi.mock("@/lib/poh/gitcoin-passport", () => ({
  verifyGitcoinPassportForUser: mocks.verifyGitcoinPassportForUser,
  hasActiveGitcoinVerification: vi.fn(() => false),
  GitcoinPassportError: class GitcoinPassportError extends Error {
    statusCode = 400;
    code?: string;
    details?: Record<string, unknown>;
  },
}));
vi.mock("@/lib/poh/human-verification", () => ({
  getHumanVerificationStatus: mocks.getHumanVerificationStatus,
  filterPrizePoolEligibleUserIds: vi.fn(async (ids: string[]) => new Set(ids)),
}));

import {
  PreBroadcastError,
  UnconfirmedBroadcastError,
} from "@/lib/privy-server-wallets";
import { buildExtensionSessionPopMessage } from "@/lib/extension-session";
import { buildDeleteSignatureMessage } from "@/lib/protocol/canonical-action";
import { buildSignatureMessage } from "@/lib/protocol/canonical-comment";
import { targetHash } from "@/lib/protocol/target";
import {
  deleteProtocolCommentByAuthor,
  ingestSignedComment,
  syncMissingUserWalletsFromPrivy,
} from "@/lib/protocol/service";
import { resolveAuthorDisplaysBatch } from "@/lib/protocol/identity";
import { prepareForceIncludePayload } from "@/lib/protocol/force-include";
import { fetchJsonFromArweaveDetailed } from "@/lib/protocol/arweave";
import { getReputationPassport } from "@/lib/protocol/reputation";
import {
  verifyEthUsdcDeposit,
  verifySolanaUsdcDeposit,
} from "@/lib/prize-pools/verify-usdc";
import {
  computeExpectedOnChainDrip,
  computeSplitterAvailableMicroUsdc,
} from "@/lib/prize-pools/multisplitter-sync";
import { SPLITTER_SETTLED_EARNING_WHERE } from "@/lib/prize-pools/service";
import { POST as postExtensionSession } from "@/app/api/v1/extension/session/route";
import {
  POST as postWithdraw,
  DELETE as deleteWithdraw,
} from "@/app/api/wallets/me/withdraw/route";
import { POST as postPoolDonate } from "@/app/api/pools/donate/route";
import { GET as getPoolByTopic } from "@/app/api/pools/[topicType]/[topicKey]/route";
import { GET as getThreadRoute } from "@/app/api/v1/thread/[targetHash]/route";
import { GET as getRecentCommentsRoute } from "@/app/api/v1/apps/[appId]/comments/recent/route";
import { maxDuration as distributePoolsMaxDuration } from "@/app/api/cron/distribute-pools/route";
import { POST as postHumanityComplete } from "@/app/api/v1/humanity/complete/route";
import { POST as postGitcoinVerify } from "@/app/api/v1/humanity/gitcoin/verify/route";
import { buildContentSecurityPolicy, middleware } from "@/middleware";

function makeSignedDelete(
  kp: nacl.SignKeyPair,
  commentId: string,
  cidHash: string,
) {
  const author = encodeBase58(kp.publicKey);
  const unsigned = {
    protocol: "comment-protocol" as const,
    schema: "delete.v1" as const,
    author,
    comment_id: commentId,
    comment_cid_hash: cidHash,
    created_at: new Date().toISOString(),
    nonce: "del_nonce_12345678",
    client: "test-client",
  };
  const msg = buildDeleteSignatureMessage(unsigned);
  const sig = encodeBase58(nacl.sign.detached(new TextEncoder().encode(msg), kp.secretKey));
  return { ...unsigned, signature: sig };
}

function makeSignedComment(kp: nacl.SignKeyPair, targetUrl: string) {
  const author = encodeBase58(kp.publicKey);
  const tHash = targetHash("url", targetUrl);
  const unsigned = {
    protocol: "comment-protocol" as const,
    schema: "comment.v1" as const,
    author,
    target: { type: "url" as const, id: targetUrl },
    target_hash: tHash,
    parent: null,
    body: "Attempting private board leak",
    body_format: "plain_text" as const,
    created_at: new Date().toISOString(),
    nonce: "cmt_nonce_12345678",
    client: "extension",
  };
  const msg = buildSignatureMessage(unsigned);
  const sig = encodeBase58(nacl.sign.detached(new TextEncoder().encode(msg), kp.secretKey));
  return { ...unsigned, signature: sig };
}

describe("Dec 27 2026 Audit Remediation (comment-protocol)", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.EXTENSION_SESSION_SECRET = "test-extension-secret-32-chars-min!!";
    delete process.env.REQUIRE_EXT_SESSION_POP;
    mocks.checkRateLimit.mockResolvedValue({ allowed: true, retryAfterSeconds: 0 });
    mocks.prisma.protocolCommentVote.findFirst.mockResolvedValue(null);
    mocks.prisma.protocolStakedClaim.findFirst.mockResolvedValue(null);
    mocks.prisma.protocolCommunityNote.findFirst.mockResolvedValue(null);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const k of Object.keys(process.env)) {
      if (!(k in originalEnv)) delete process.env[k];
    }
    Object.assign(process.env, originalEnv);
  });

  describe("C-7: Arbitrary comment deletion & extension session key binding", () => {
    it("blocks attacker using victim extPubkey + attacker user.walletAddress in deleteProtocolCommentByAuthor", async () => {
      const attackerKp = nacl.sign.keyPair();
      const victimKp = nacl.sign.keyPair();
      const attackerWallet = encodeBase58(attackerKp.publicKey);
      const victimWallet = encodeBase58(victimKp.publicKey);
      const cidHash = "a".repeat(64);
      const signedDelete = makeSignedDelete(attackerKp, "cmt_victim", cidHash);

      mocks.prisma.$transaction.mockImplementationOnce(async (fn: (tx: typeof mocks.prisma) => unknown) =>
        fn(mocks.prisma),
      );
      mocks.prisma.protocolComment.findUnique.mockResolvedValueOnce({
        id: "cmt_victim",
        userId: "user_victim",
        authorWallet: victimWallet,
        cidHash,
        authorDeletedAt: null,
      });
      mocks.prisma.user.findUnique.mockResolvedValueOnce({
        id: "user_attacker",
        walletAddress: attackerWallet,
      });

      await expect(
        deleteProtocolCommentByAuthor("cmt_victim", "user_attacker", signedDelete, victimWallet),
      ).rejects.toThrow("Not authorized to delete this comment");
      expect(mocks.prisma.protocolComment.update).not.toHaveBeenCalled();
    });

    it("rejects colliding extPubkey owned by another user or another author's comments and verifies Ed25519 PoP", async () => {
      const victimKp = nacl.sign.keyPair();
      const victimPubkey = encodeBase58(victimKp.publicKey);
      const userKp = nacl.sign.keyPair();
      const userPubkey = encodeBase58(userKp.publicKey);

      mocks.getAuthedPrivyUser.mockResolvedValue({
        id: "user_attacker",
        privyDid: "did:privy:attacker",
        username: "attacker",
        walletAddress: encodeBase58(nacl.sign.keyPair().publicKey),
        ethWalletAddress: "0x1111111111111111111111111111111111111111",
        karma: 0,
        extSessionVersion: 0,
      });

      // 1. Collides with another user's User.walletAddress -> 409
      mocks.prisma.user.findUnique.mockResolvedValueOnce({ id: "user_victim" });
      const resWalletCollision = await postExtensionSession(
        new NextRequest("https://www.commentprotocol.com/api/v1/extension/session", {
          method: "POST",
          headers: { Authorization: "Bearer privy-tok", "Content-Type": "application/json" },
          body: JSON.stringify({ extPubkey: victimPubkey }),
        }),
      );
      expect(resWalletCollision.status).toBe(409);

      // 2. Collides with another author's ProtocolComment.authorWallet -> 409
      mocks.prisma.user.findUnique.mockResolvedValueOnce(null);
      mocks.prisma.protocolComment.findFirst.mockResolvedValueOnce({ id: "cmt_victim_1" });
      const resCommentCollision = await postExtensionSession(
        new NextRequest("https://www.commentprotocol.com/api/v1/extension/session", {
          method: "POST",
          headers: { Authorization: "Bearer privy-tok", "Content-Type": "application/json" },
          body: JSON.stringify({ extPubkey: victimPubkey }),
        }),
      );
      expect(resCommentCollision.status).toBe(409);

      // 3. Invalid Ed25519 PoP signature -> 401
      mocks.prisma.user.findUnique.mockResolvedValueOnce(null);
      mocks.prisma.protocolComment.findFirst.mockResolvedValueOnce(null);
      const ts = new Date().toISOString();
      const nonce = "nonce_pop_12345678";
      const wrongSig = encodeBase58(
        nacl.sign.detached(
          new TextEncoder().encode(
            buildExtensionSessionPopMessage({
              extPubkey: userPubkey,
              subject: "user_attacker",
              timestamp: ts,
              nonce,
            }),
          ),
          victimKp.secretKey, // wrong key!
        ),
      );
      const resBadPop = await postExtensionSession(
        new NextRequest("https://www.commentprotocol.com/api/v1/extension/session", {
          method: "POST",
          headers: { Authorization: "Bearer privy-tok", "Content-Type": "application/json" },
          body: JSON.stringify({
            extPubkey: userPubkey,
            popSignature: wrongSig,
            popTimestamp: ts,
            popNonce: nonce,
          }),
        }),
      );
      expect(resBadPop.status).toBe(401);

      // 4. Valid Ed25519 PoP signature with REQUIRE_EXT_SESSION_POP=true -> 200
      process.env.REQUIRE_EXT_SESSION_POP = "true";
      mocks.prisma.user.findUnique.mockResolvedValueOnce(null);
      mocks.prisma.protocolComment.findFirst.mockResolvedValueOnce(null);
      const goodSig = encodeBase58(
        nacl.sign.detached(
          new TextEncoder().encode(
            buildExtensionSessionPopMessage({
              extPubkey: userPubkey,
              subject: "user_attacker",
              timestamp: ts,
              nonce,
            }),
          ),
          userKp.secretKey,
        ),
      );
      const resGoodPop = await postExtensionSession(
        new NextRequest("https://www.commentprotocol.com/api/v1/extension/session", {
          method: "POST",
          headers: { Authorization: "Bearer privy-tok", "Content-Type": "application/json" },
          body: JSON.stringify({
            extPubkey: userPubkey,
            popSignature: goodSig,
            popTimestamp: ts,
            popNonce: nonce,
          }),
        }),
      );
      expect(resGoodPop.status).toBe(200);
    });
  });

  describe("C-8: Withdrawal processing state & single-refund guard", () => {
    it("inserts withdrawals with status 'processing', guards PreBroadcastError refund with updateMany count === 1, and holds UnconfirmedBroadcastError without refunding", async () => {
      const destWallet = Keypair.generate().publicKey.toBase58();
      mocks.getAuthedPrivyUser.mockResolvedValue({
        id: "user_w1",
        privyDid: "did:privy:w1",
        walletAddress: destWallet,
        ethWalletAddress: null,
      });
      mocks.verifyPrivyUserOwnsSolanaWallet.mockResolvedValue(true);
      mocks.checkSolanaUsdcAtaExists.mockResolvedValue({ ok: true, exists: true });

      // Step 1 transaction creates withdrawal with status: "processing"
      mocks.prisma.$transaction
        .mockImplementationOnce(async (fn: (tx: typeof mocks.prisma) => unknown) => fn(mocks.prisma))
        // Step 2 catch-block refund transaction simulates updateMany count === 0 (already handled)
        .mockImplementationOnce(async (fn: (tx: typeof mocks.prisma) => unknown) => fn(mocks.prisma));

      mocks.prisma.$executeRaw.mockResolvedValueOnce(1);
      mocks.prisma.user.updateMany.mockResolvedValueOnce({ count: 1 });
      mocks.prisma.userWithdrawalRequest.create.mockResolvedValueOnce({
        id: "wd_1",
        createdAt: new Date(),
      });
      mocks.prisma.userWalletLedger.create.mockResolvedValueOnce({ id: "led_1" });
      mocks.sendSolanaUsdcFromPrivyServerWallet.mockRejectedValueOnce(
        new PreBroadcastError("RPC preflight simulation failed"),
      );
      // Simulate row was not in status "processing" (count: 0) -> MUST NOT increment balance!
      mocks.prisma.userWithdrawalRequest.updateMany.mockResolvedValueOnce({ count: 0 });

      const res = await postWithdraw(
        new NextRequest("https://www.commentprotocol.com/api/wallets/me/withdraw", {
          method: "POST",
          headers: { Authorization: "Bearer tok", "Content-Type": "application/json" },
          body: JSON.stringify({
            chain: "solana",
            amountUsdc: "5.00",
            destinationAddress: destWallet,
          }),
        }),
      );

      expect(res.status).toBe(502);
      expect(mocks.prisma.userWithdrawalRequest.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ status: "processing" }),
        }),
      );
      expect(mocks.prisma.userWithdrawalRequest.updateMany).toHaveBeenCalledWith({
        where: { id: "wd_1", status: "processing", payoutTxHash: null },
        data: { status: "rejected" },
      });
      // Because count === 0, user balance MUST NOT be double-refunded!
      expect(mocks.prisma.user.update).not.toHaveBeenCalled();

      // C-V4-01: UnconfirmedBroadcastError persists payoutTxHash and returns 202 without refunding
      const pendingSig = "5".repeat(88);
      mocks.prisma.$transaction
        .mockImplementationOnce(async (fn: (tx: typeof mocks.prisma) => unknown) => fn(mocks.prisma))
        .mockImplementationOnce(async (ops: Promise<unknown>[]) => Promise.all(ops));
      mocks.prisma.$executeRaw.mockResolvedValueOnce(1);
      mocks.prisma.user.updateMany.mockResolvedValueOnce({ count: 1 });
      mocks.prisma.userWithdrawalRequest.create.mockResolvedValueOnce({
        id: "wd_2",
        createdAt: new Date(),
      });
      mocks.prisma.userWalletLedger.create.mockResolvedValueOnce({ id: "led_2" });
      mocks.prisma.userWithdrawalRequest.updateMany.mockResolvedValueOnce({ count: 1 });
      mocks.prisma.userWalletLedger.update.mockResolvedValueOnce({ id: "led_2" });
      mocks.sendSolanaUsdcFromPrivyServerWallet.mockRejectedValueOnce(
        new UnconfirmedBroadcastError(pendingSig, "Confirmation timeout", {
          chain: "solana",
          lastValidBlockHeight: 123_456,
        }),
      );

      const pendingRes = await postWithdraw(
        new NextRequest("https://www.commentprotocol.com/api/wallets/me/withdraw", {
          method: "POST",
          headers: { Authorization: "Bearer tok", "Content-Type": "application/json" },
          body: JSON.stringify({
            chain: "solana",
            amountUsdc: "5.00",
            destinationAddress: destWallet,
          }),
        }),
      );
      expect(pendingRes.status).toBe(202);
      const pendingJson = (await pendingRes.json()) as {
        pending: boolean;
        withdrawal: { status: string; payoutTxHash: string | null };
      };
      expect(pendingJson.pending).toBe(true);
      expect(pendingJson.withdrawal.status).toBe("processing");
      expect(pendingJson.withdrawal.payoutTxHash).toBe(pendingSig);
      expect(mocks.prisma.user.update).not.toHaveBeenCalled();

      // DELETE only matches legacy status: "pending" (returns 404 when none found)
      mocks.prisma.$transaction.mockImplementationOnce(
        async (fn: (tx: typeof mocks.prisma) => unknown) => fn(mocks.prisma),
      );
      mocks.prisma.userWithdrawalRequest.findFirst.mockResolvedValueOnce(null);
      const delRes = await deleteWithdraw(
        new NextRequest("https://www.commentprotocol.com/api/wallets/me/withdraw?id=wd_1", {
          method: "DELETE",
          headers: { Authorization: "Bearer tok" },
        }),
      );
      expect(delRes.status).toBe(404);
      expect(mocks.prisma.userWithdrawalRequest.findFirst).toHaveBeenCalledWith({
        where: { id: "wd_1", userId: "user_w1", status: "pending", payoutTxHash: null },
      });
    });
  });

  describe("C-9: Deposit freshness/confirmations, board allowlist, and shared-treasury auth", () => {
    it("rejects stale >24h Solana deposits and requires finalized commitment", async () => {
      const sig = encodeBase58(new Uint8Array(64).fill(7));
      const recipient = Keypair.generate().publicKey.toBase58();
      const staleBlockTime = Math.floor(Date.now() / 1000) - 25 * 3600;
      mocks.solanaRpc.mockResolvedValueOnce({
        blockTime: staleBlockTime,
        meta: { err: null, preTokenBalances: [], postTokenBalances: [] },
        transaction: { message: { accountKeys: [] } },
      });

      const res = await verifySolanaUsdcDeposit({
        txSignature: sig,
        expectedRecipientOwner: recipient,
      });
      expect(res.ok).toBe(false);
      expect(mocks.solanaRpc).toHaveBeenCalledWith(
        "getTransaction",
        [sig, expect.objectContaining({ commitment: "finalized" })],
        12_000,
      );
      if (!res.ok) expect(res.error).toContain("24 hours");
    });

    it("enforces eth_chainId, receipt.removed, and >= 12 confirmations in verifyEthUsdcDeposit", async () => {
      const txHash = "0x" + "ab".repeat(32);
      const recipient = "0x9B67fE40E2b4CEC4922c7A9186fd3D621021E219";

      // Wrong chainId (e.g. Sepolia 0xaa36a7 instead of mainnet 1)
      mocks.jsonRpcPost
        .mockResolvedValueOnce("0xaa36a7")
        .mockResolvedValueOnce({ status: "0x1", blockNumber: "0x100", logs: [] });
      const wrongChain = await verifyEthUsdcDeposit({
        txHash,
        expectedRecipientAddress: recipient,
        chainId: 1,
      });
      expect(wrongChain.ok).toBe(false);
      if (!wrongChain.ok) expect(wrongChain.error).toContain("chainId mismatch");

      // Reorged receipt (`removed: true`)
      mocks.jsonRpcPost
        .mockResolvedValueOnce("0x1")
        .mockResolvedValueOnce({ status: "0x1", removed: true, blockNumber: "0x100", logs: [] });
      const removedRes = await verifyEthUsdcDeposit({
        txHash,
        expectedRecipientAddress: recipient,
        chainId: 1,
      });
      expect(removedRes.ok).toBe(false);
      if (!removedRes.ok) expect(removedRes.error).toContain("reorganization");

      // Insufficient confirmations (< 12 blocks)
      mocks.jsonRpcPost
        .mockResolvedValueOnce("0x1")
        .mockResolvedValueOnce({ status: "0x1", removed: false, blockNumber: "0x100", logs: [] })
        .mockResolvedValueOnce("0x105") // only 5 blocks ahead
        .mockResolvedValueOnce({ timestamp: `0x${Math.floor(Date.now() / 1000).toString(16)}` });
      const lowConf = await verifyEthUsdcDeposit({
        txHash,
        expectedRecipientAddress: recipient,
        chainId: 1,
      });
      expect(lowConf.ok).toBe(false);
      if (!lowConf.ok) expect(lowConf.error).toContain("12 confirmations");
    });

    it("rejects arbitrary or private board topicKeys and unauthenticated shared-treasury donations on POST /api/pools/donate", async () => {
      mocks.prisma.prizePoolDonation.findFirst.mockResolvedValue(null);
      mocks.prisma.userWalletLedger.findUnique.mockResolvedValue(null);
      mocks.prisma.protocolRevenueEvent.findUnique.mockResolvedValue(null);
      mocks.prisma.domain.findUnique.mockResolvedValue(null);

      // 1. Arbitrary board key rejected with 400
      const resBadBoard = await postPoolDonate(
        new NextRequest("https://www.commentprotocol.com/api/pools/donate", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            topicType: "board",
            topicKey: "topnews:attacker-custom-board",
            chain: "ethereum",
            txHash: "0x" + "11".repeat(32),
          }),
        }),
      );
      expect(resBadBoard.status).toBe(400);

      // 2. Private board key rejected with 400
      const resPrivateBoard = await postPoolDonate(
        new NextRequest("https://www.commentprotocol.com/api/pools/donate", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            topicType: "board",
            topicKey: "topnews:a-rich-mans-news",
            chain: "ethereum",
            txHash: "0x" + "11".repeat(32),
          }),
        }),
      );
      expect(resPrivateBoard.status).toBe(400);

      // 3. Unauthenticated shared-treasury ETH donation rejected with 401
      const donorEth = "0x2222222222222222222222222222222222222222";
      const treasuryEth = "0x9b67fe40e2b4cec4922c7a9186fd3d621021e219";
      const nowHex = `0x${Math.floor(Date.now() / 1000).toString(16)}`;
      mocks.prisma.prizePool.findUnique.mockResolvedValueOnce(null);
      mocks.jsonRpcPost
        .mockResolvedValueOnce("0x1")
        .mockResolvedValueOnce({
          status: "0x1",
          removed: false,
          blockNumber: "0x100",
          from: donorEth,
          logs: [
            {
              address: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
              topics: [
                "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef",
                "0x" + "0".repeat(24) + donorEth.slice(2),
                "0x" + "0".repeat(24) + treasuryEth.slice(2),
              ],
              data: "0x" + (10_000_000).toString(16),
            },
          ],
        })
        .mockResolvedValueOnce("0x120")
        .mockResolvedValueOnce({ timestamp: nowHex });
      mocks.getAuthedDbUser.mockResolvedValueOnce(null);

      const resUnauth = await postPoolDonate(
        new NextRequest("https://www.commentprotocol.com/api/pools/donate", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            topicType: "board",
            topicKey: "topnews:crypto",
            chain: "ethereum",
            txHash: "0x" + "22".repeat(32),
          }),
        }),
      );
      expect(resUnauth.status).toBe(401);
    });
  });

  describe("C-4, C-10, H-6 & M-11: On-chain reserve math, withdrawable filter, cron config & late-linked wallets", () => {
    it("computes exact pro-rata on-chain drip and detects 100x reserve shortfall (C-4 / C-10)", () => {
      // $50 reserve (50_000_000 micro-USDC), 1% daily (100 bps), 30 winners -> $0.50 (500_000) << $10 (10_000_000)
      const expected = computeExpectedOnChainDrip(BigInt(50_000_000), 100, 30);
      expect(expected).toBe(BigInt(500_000));
      expect(expected < BigInt(10_000_000)).toBe(true);

      // $1,000 reserve, 1% daily, 15 winners -> $5.00 (5_000_000)
      expect(computeExpectedOnChainDrip(BigInt(1_000_000_000), 100, 15)).toBe(BigInt(5_000_000));
    });

    it("computes exact available splitter balance so already-claimed UserShareStates are filtered out (C-10)", () => {
      const rpsScale = BigInt("1000000000000000000");
      const pool = {
        totalShares: BigInt(10),
        totalWithdrawn: BigInt(0),
        lastRecordedTotalReceived: BigInt(10_000_000),
        lastRecordedRps: rpsScale * BigInt(1_000_000),
      };
      // Already withdrawn everything -> available === 0n
      expect(
        computeSplitterAvailableMicroUsdc(pool, BigInt(10_000_000), {
          initialized: true,
          shares: BigInt(1),
          accrual: BigInt(1_000_000),
          withdrawn: BigInt(1_000_000),
          rpsAtLastChange: pool.lastRecordedRps,
        }),
      ).toBe(BigInt(0));

      // Unclaimed 1 USDC -> available === 1_000_000n
      expect(
        computeSplitterAvailableMicroUsdc(pool, BigInt(10_000_000), {
          initialized: true,
          shares: BigInt(1),
          accrual: BigInt(1_000_000),
          withdrawn: BigInt(0),
          rpsAtLastChange: pool.lastRecordedRps,
        }),
      ).toBe(BigInt(1_000_000));
    });

    it("configures maxDuration=300, Vercel cron at 2 8 * * *, and immutable settledOnSolanaSplitter filter (C-10, H-6, M-11)", () => {
      expect(distributePoolsMaxDuration).toBe(300);
      const vercelCfg = JSON.parse(
        fs.readFileSync(path.resolve(__dirname, "../../vercel.json"), "utf8"),
      ) as {
        crons: Array<{ path: string; schedule: string }>;
        headers: Array<{ source: string; headers: Array<{ key: string; value: string }> }>;
      };
      const distCron = vercelCfg.crons.find((c) => c.path === "/api/cron/distribute-pools");
      expect(distCron?.schedule).toBe("2 8 * * *");
      const apiHeaders = vercelCfg.headers.find((h) => h.source === "/api/(.*)")?.headers ?? [];
      expect(apiHeaders).toContainEqual({
        key: "Content-Security-Policy",
        value: "default-src 'none'; sandbox",
      });

      // M-11: Filter checks settledOnSolanaSplitter (never live user.walletAddress)
      const serializedWhere = JSON.stringify(SPLITTER_SETTLED_EARNING_WHERE, (_k, v) =>
        typeof v === "bigint" ? v.toString() : v,
      );
      expect(serializedWhere).toContain("settledOnSolanaSplitter");
      expect(serializedWhere).not.toContain("walletAddress");
    });
  });

  describe("H-5, H-11, H-12, H-13: Recent comments time bounds, wallet sync, DA status & private board isolation", () => {
    it("H-5: validates and forwards since/until query params on /comments/recent", async () => {
      const badRes = await getRecentCommentsRoute(
        new NextRequest(
          "https://www.commentprotocol.com/api/v1/apps/topnews/comments/recent?since=not-a-date",
        ),
        { params: Promise.resolve({ appId: "topnews" }) },
      );
      expect(badRes.status).toBe(400);

      mocks.prisma.protocolComment.findMany.mockResolvedValueOnce([]);
      const okRes = await getRecentCommentsRoute(
        new NextRequest(
          "https://www.commentprotocol.com/api/v1/apps/topnews/comments/recent?since=2026-12-26T08:00:00.000Z&until=2026-12-27T08:00:00.000Z",
        ),
        { params: Promise.resolve({ appId: "topnews" }) },
      );
      expect(okRes.status).toBe(200);
      expect(mocks.prisma.protocolComment.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            createdAt: {
              gte: new Date("2026-12-26T08:00:00.000Z"),
              lt: new Date("2026-12-27T08:00:00.000Z"),
            },
          }),
        }),
      );
    });

    it("H-11: normalizes ethWalletAddress lowercase, omits failed DB writes, omits null usernames, and rate-limits thread GET", async () => {
      mocks.fetchPrivyUserAccountsStrict.mockResolvedValueOnce({
        configured: true,
        ok: true,
        summary: {
          twitterConnected: false,
          twitterUsername: null,
          solanaWallets: [Keypair.generate().publicKey.toBase58()],
          evmWallets: ["0xAbCdEf0123456789AbCdEf0123456789AbCdEf01"],
        },
      });
      // Simulate Solana link failure (user not found in linkWalletToUser -> false) and EVM write success
      mocks.prisma.user.findUnique.mockResolvedValueOnce(null);
      mocks.prisma.user.updateMany.mockResolvedValueOnce({ count: 1 });

      const synced = await syncMissingUserWalletsFromPrivy(
        "user_h11",
        "did:privy:h11",
        null,
        null,
      );
      expect(synced.walletAddress).toBeNull();
      expect(synced.ethWalletAddress).toBe("0xabcdef0123456789abcdef0123456789abcdef01");
      expect(mocks.prisma.user.updateMany).toHaveBeenCalledWith({
        where: { id: "user_h11", ethWalletAddress: null },
        data: { ethWalletAddress: "0xabcdef0123456789abcdef0123456789abcdef01" },
      });

      // resolveAuthorDisplaysBatch returns ONLY real usernames (never wallet prefixes)
      mocks.prisma.user.findMany
        .mockResolvedValueOnce([{ id: "u_noname", username: null }])
        .mockResolvedValueOnce([]);
      const displayMap = await resolveAuthorDisplaysBatch([
        { authorWallet: "EphemeralKey1111111111111111111111111111111", userId: "u_noname" },
      ]);
      expect(displayMap.size).toBe(0);

      // GET /api/v1/thread/[targetHash] enforces rate limit
      mocks.checkRateLimit.mockResolvedValueOnce({ allowed: false, retryAfterSeconds: 30 });
      const rlRes = await getThreadRoute(
        new NextRequest(`https://www.commentprotocol.com/api/v1/thread/${"a".repeat(64)}`),
        { params: Promise.resolve({ targetHash: "a".repeat(64) }) },
      );
      expect(rlRes.status).toBe(429);
    });

    it("H-12: fetchJsonFromArweaveDetailed classifies 404/410 as permanent not_found and 503 as transient_error", async () => {
      const fakeId = "A".repeat(43);
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(new Response("Not Found", { status: 404 }))
        .mockResolvedValueOnce(new Response("Gone", { status: 410 }))
        .mockResolvedValueOnce(new Response("Service Unavailable", { status: 503 }));

      expect(await fetchJsonFromArweaveDetailed(fakeId)).toEqual({ status: "not_found" });
      expect(await fetchJsonFromArweaveDetailed(fakeId)).toEqual({ status: "not_found" });
      expect(await fetchJsonFromArweaveDetailed(fakeId)).toEqual({ status: "transient_error" });
    });

    it("H-13: unconditionally rejects private TopNews board (a-rich-mans-news) regardless of appId", async () => {
      const kp = nacl.sign.keyPair();
      const signed = makeSignedComment(kp, "https://topnews.network/a-rich-mans-news/item/secret-1");

      await expect(
        ingestSignedComment(signed, { appId: "extension" }),
      ).rejects.toThrow("Private board comments are not permitted on public protocol");

      await expect(
        prepareForceIncludePayload({ kind: "comment", appId: "extension", comment: signed }),
      ).rejects.toThrow("Private board comments are not permitted on public protocol");
    });
  });

  describe("M-14, M-16, L-4, L-6: Passport fields/OG69 boost, CSP parity, virtual pool GET & PoH cache invalidation", () => {
    it("M-14: getReputationPassport exposes Sybil fields, counts userId-linked comments, and applies OG69 $100k boost", async () => {
      const wallet = Keypair.generate().publicKey.toBase58();
      mocks.prisma.user.findFirst.mockResolvedValueOnce({
        id: "u_og69",
        username: "founder",
        walletAddress: wallet,
        ethWalletAddress: "0xabc0000000000000000000000000000000000001",
        gitcoinPassportAddress: "0xabc0000000000000000000000000000000000001",
        humanityAppScopedUserId: "hum_user_42",
        reputationMicroUsdc: BigInt(25_000_000),
        protocolReputationScore: 10,
        agentReputationScore: 0,
        humanityTier: 1,
        categoryReputation: {},
        onChainProfilePda: null,
        humanityVerified: true,
        humanityVerifiedAt: new Date("2026-12-01T00:00:00Z"),
        humanityExpiresAt: new Date("2027-12-01T00:00:00Z"),
        gitcoinVerified: true,
        gitcoinScore: 30,
        gitcoinVerifiedAt: new Date("2026-12-01T00:00:00Z"),
        gitcoinExpiresAt: new Date("2027-12-01T00:00:00Z"),
        og69Verified: true,
      });
      // H-V4-30: getReputationPassport uses count + groupBy + aggregate instead of findMany
      mocks.prisma.protocolComment.count.mockResolvedValueOnce(2);
      mocks.prisma.protocolComment.groupBy.mockResolvedValueOnce([{ appId: "topnews" }]);
      mocks.prisma.protocolCommentTip.aggregate.mockResolvedValueOnce({
        _count: { _all: 0 },
        _sum: { amountLamports: null },
      });
      mocks.prisma.protocolCommunityNote.count.mockResolvedValueOnce(0);
      mocks.prisma.protocolReport.count.mockResolvedValueOnce(0);
      mocks.computeUserBadges.mockResolvedValueOnce({
        badges: [],
        streakDays: 3,
        totalComments: 12,
      });

      const passport = await getReputationPassport(wallet);
      expect(passport).not.toBeNull();
      expect(passport!.ethWalletAddress).toBe("0xabc0000000000000000000000000000000000001");
      expect(passport!.gitcoinPassportAddress).toBe("0xabc0000000000000000000000000000000000001");
      expect(passport!.humanityAppScopedUserId).toBe("hum_user_42");
      expect(passport!.reputationUsdc).toBe(100_025);
      expect(passport!.commentCount).toBe(12);
      expect(mocks.prisma.protocolComment.count).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            OR: expect.arrayContaining([
              { userId: "u_og69" },
              { userId: null, authorWallet: wallet },
            ]),
          }),
        }),
      );
    });

    it("M-16: middleware serves strict sandboxed CSP on /api/* and Privy v3/hCaptcha/Coinbase/Reown origins on HTML pages", () => {
      const apiCsp = buildContentSecurityPolicy("/api/v1/thread/abc", true);
      expect(apiCsp).toBe("default-src 'none'; sandbox");

      const apiRes = middleware(new NextRequest("https://www.commentprotocol.com/api/pools"));
      expect(apiRes.headers.get("Content-Security-Policy")).toBe("default-src 'none'; sandbox");

      const htmlCsp = buildContentSecurityPolicy("/", true);
      expect(htmlCsp).toContain("https://*.privy.io");
      expect(htmlCsp).toContain("https://js.hcaptcha.com");
      expect(htmlCsp).toContain("https://*.hcaptcha.com");
      expect(htmlCsp).toContain("https://secure.walletconnect.com");
      expect(htmlCsp).toContain("https://secure-mobile.walletconnect.org");
      expect(htmlCsp).toContain("https://keys.coinbase.com");
      expect(htmlCsp).toContain("https://checkout.stripe.com");
      expect(htmlCsp).toContain("https://fonts.reown.com");
    });

    it("L-4: GET /api/pools/[topicType]/[topicKey] returns virtual $0 pool without writing to DB", async () => {
      mocks.prisma.prizePool.findUnique.mockResolvedValue(null);
      mocks.prisma.comment.findMany.mockResolvedValueOnce([]);
      mocks.prisma.protocolComment.findMany.mockResolvedValueOnce([]);
      const res = await getPoolByTopic(
        new Request("https://www.commentprotocol.com/api/pools/domain/never-seen.example"),
        { params: Promise.resolve({ topicType: "domain", topicKey: "never-seen.example" }) },
      );
      expect(res.status).toBe(200);
      expect(mocks.prisma.prizePool.create).not.toHaveBeenCalled();
      const json = (await res.json()) as { pool: { totalBalanceMicroUsdc: string } };
      expect(json.pool.totalBalanceMicroUsdc).toBe("0");
    });

    it("L-6: Humanity and Gitcoin verify routes invalidate user badge cache on success", async () => {
      mocks.getAuthedPrivyUser.mockResolvedValue({ id: "u_poh" });
      mocks.getHumanVerificationStatus.mockResolvedValue({ verified: true });

      mocks.completeHumanityVerification.mockResolvedValueOnce({ verified: true });
      const resHum = await postHumanityComplete(
        new NextRequest("https://www.commentprotocol.com/api/v1/humanity/complete", {
          method: "POST",
          headers: { Authorization: "Bearer tok", "Content-Type": "application/json" },
          body: JSON.stringify({ code: "abc", state: "xyz" }),
        }),
      );
      expect(resHum.status).toBe(200);
      expect(mocks.invalidateUserBadgeCacheAsync).toHaveBeenCalledWith("u_poh");

      mocks.invalidateUserBadgeCacheAsync.mockClear();
      mocks.verifyGitcoinPassportForUser.mockResolvedValueOnce({
        score: 25,
        threshold: 20,
        address: "0x1111111111111111111111111111111111111111",
        verifiedAt: new Date().toISOString(),
        expiresAt: new Date().toISOString(),
      });
      const resGit = await postGitcoinVerify(
        new NextRequest("https://www.commentprotocol.com/api/v1/humanity/gitcoin/verify", {
          method: "POST",
          headers: { Authorization: "Bearer tok", "Content-Type": "application/json" },
          body: JSON.stringify({}),
        }),
      );
      expect(resGit.status).toBe(200);
      expect(mocks.invalidateUserBadgeCacheAsync).toHaveBeenCalledWith("u_poh");
    });
  });
});
