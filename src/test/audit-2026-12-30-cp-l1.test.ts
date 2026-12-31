import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";
import { Keypair, PublicKey } from "@solana/web3.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { decodeReputationLeafV1 } from "@/lib/protocol/reputation-leaf";

const afterCallbacks: Array<() => Promise<unknown> | unknown> = [];

const mocks = vi.hoisted(() => ({
  prisma: {
    $transaction: vi.fn(),
    $queryRaw: vi.fn(),
    $executeRaw: vi.fn(),
    user: {
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
    comment: {
      findMany: vi.fn(async (): Promise<unknown[]> => []),
      count: vi.fn(async () => 0),
      groupBy: vi.fn(async (): Promise<unknown[]> => []),
    },
    meme: {
      groupBy: vi.fn(async (): Promise<unknown[]> => []),
    },
    protocolComment: {
      findUnique: vi.fn(),
      findMany: vi.fn(async (): Promise<unknown[]> => []),
      count: vi.fn(async () => 0),
      groupBy: vi.fn(async (): Promise<unknown[]> => []),
    },
    protocolIpfsBlob: {
      findMany: vi.fn(async (): Promise<unknown[]> => []),
      findUnique: vi.fn(async (): Promise<unknown> => null),
      upsert: vi.fn(async () => ({})),
    },
    protocolBatch: {
      findMany: vi.fn(async (): Promise<unknown[]> => []),
    },
    protocolActionBatch: {
      findMany: vi.fn(async (): Promise<unknown[]> => []),
    },
    protocolStakedClaim: {
      findMany: vi.fn(async (): Promise<unknown[]> => []),
    },
    protocolCommentTip: {
      aggregate: vi.fn(async () => ({
        _count: { _all: 0 },
        _sum: { amountMicroUsdc: BigInt(0) },
      })),
    },
    protocolCommunityNote: {
      count: vi.fn(async () => 0),
    },
    protocolReport: {
      count: vi.fn(async () => 0),
    },
    prizePool: {
      findUnique: vi.fn(),
      findMany: vi.fn(async (): Promise<unknown[]> => []),
      create: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
    prizePoolDonation: {
      findUnique: vi.fn(async (): Promise<unknown> => null),
      findFirst: vi.fn(async (): Promise<unknown> => null),
      create: vi.fn(),
    },
    prizePoolDistribution: {
      findUnique: vi.fn(async (): Promise<unknown> => null),
      create: vi.fn(),
      update: vi.fn(),
    },
    prizePoolEarning: {
      createMany: vi.fn(),
      updateMany: vi.fn(),
      groupBy: vi.fn(async (): Promise<unknown[]> => []),
    },
    protocolRevenueEvent: {
      findUnique: vi.fn(async (): Promise<unknown> => null),
      create: vi.fn(),
    },
    userWalletLedger: {
      findUnique: vi.fn(async (): Promise<unknown> => null),
      findMany: vi.fn(async (): Promise<unknown[]> => []),
    },
    userWithdrawalRequest: {
      findMany: vi.fn(async (): Promise<unknown[]> => []),
    },
    reputationSnapshot: {
      findUnique: vi.fn(async (): Promise<unknown> => null),
      create: vi.fn(),
      update: vi.fn(),
    },
    reputationSnapshotEntry: {
      createMany: vi.fn(async (_args?: { data: Array<Record<string, unknown>> }) => ({ count: 0 })),
      count: vi.fn(async () => 0),
      findMany: vi.fn(async (): Promise<unknown[]> => []),
    },
    domain: {
      findUnique: vi.fn(async (): Promise<unknown> => null),
    },
    rewardPool: {
      upsert: vi.fn(async () => ({})),
    },
  },
  getAuthedDbUser: vi.fn(),
  getAuthedPrivyUser: vi.fn(),
  computeUserBadges: vi.fn(),
  computeAuthorBadgeSummariesBatch: vi.fn(async () => new Map()),
  invalidateUserBadgeCacheAsync: vi.fn(async () => {}),
  verifySolanaUsdcDeposit: vi.fn(),
  verifyEthUsdcDeposit: vi.fn(),
  initializeSolanaMultiSplitterPool: vi.fn(),
  depositUsdcToSolanaMultiSplitterPool: vi.fn(),
  fetchOnChainPrizePoolState: vi.fn(),
  ensureProtocolConfigInitialized: vi.fn(),
  isSolanaSplitterOperatorConfigured: vi.fn(() => true),
  syncSolanaMultiSplitterDaily: vi.fn(),
  syncSolanaMultiSplitterFromSnapshot: vi.fn(),
  getTopCommentersForPool: vi.fn(async (): Promise<unknown[]> => []),
  filterPrizePoolEligibleUserIds: vi.fn(async (ids: string[]) => new Set(ids)),
  getPrivySolanaServerWallet: vi.fn(),
  signAndSendSolanaTxViaPrivy: vi.fn(),
  verifyWorldIdCloudProof: vi.fn(),
  linkWalletToUser: vi.fn(),
  pinJsonObject: vi.fn(),
  anchorSolanaMemo: vi.fn(),
  uploadJsonToArweave: vi.fn(),
  computeUserStreaksBatch: vi.fn(async () => new Map()),
}));

vi.mock("next/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("next/server")>();
  return {
    ...actual,
    after: (cb: () => Promise<unknown> | unknown) => {
      afterCallbacks.push(cb);
    },
  };
});

vi.mock("@/lib/prisma", () => ({ prisma: mocks.prisma }));
vi.mock("@/lib/redis", () => ({ getRedis: vi.fn(() => null) }));
vi.mock("@/lib/rate-limit", () => ({
  checkRateLimit: vi.fn(async () => ({ allowed: true, retryAfterSeconds: 0 })),
  getClientIp: vi.fn(() => "127.0.0.1"),
  rateLimitResponse: vi.fn((s: number, headers?: HeadersInit) =>
    new Response(JSON.stringify({ error: "rate limited", retryAfterSeconds: s }), {
      status: 429,
      headers,
    }),
  ),
}));
vi.mock("@/lib/auth-user", () => ({
  getAuthedDbUser: mocks.getAuthedDbUser,
  getAuthedPrivyUser: mocks.getAuthedPrivyUser,
  getAuthedDbUserWithMeta: vi.fn(async () => null),
  isExtensionBearerRejected: vi.fn(() => false),
  extensionBearerRejectedResponse: vi.fn(() => new Response(null, { status: 403 })),
}));
vi.mock("@/lib/badges", () => ({
  computeUserBadges: mocks.computeUserBadges,
  computeAuthorBadgeSummariesBatch: mocks.computeAuthorBadgeSummariesBatch,
  invalidateUserBadgeCacheAsync: mocks.invalidateUserBadgeCacheAsync,
  invalidateUserBadgeCache: vi.fn(),
  getEarnedBadges: vi.fn(() => []),
  toEarnedEmojiBadges: vi.fn((badges: unknown[] = []) => badges),
  microUsdcToUsdc: (micro: bigint | null | undefined) =>
    Number(micro ?? BigInt(0)) / 1_000_000,
}));
vi.mock("@/lib/prize-pools/verify-usdc", () => ({
  verifySolanaUsdcDeposit: mocks.verifySolanaUsdcDeposit,
  verifyEthUsdcDeposit: mocks.verifyEthUsdcDeposit,
}));
vi.mock("@/lib/prize-pools/multisplitter-sync", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/prize-pools/multisplitter-sync")>();
  return {
    ...actual,
    initializeSolanaMultiSplitterPool: mocks.initializeSolanaMultiSplitterPool,
    depositUsdcToSolanaMultiSplitterPool: mocks.depositUsdcToSolanaMultiSplitterPool,
    fetchOnChainPrizePoolState: mocks.fetchOnChainPrizePoolState,
    ensureProtocolConfigInitialized: mocks.ensureProtocolConfigInitialized,
    isSolanaSplitterOperatorConfigured: mocks.isSolanaSplitterOperatorConfigured,
    syncSolanaMultiSplitterDaily: mocks.syncSolanaMultiSplitterDaily,
    syncSolanaMultiSplitterFromSnapshot: mocks.syncSolanaMultiSplitterFromSnapshot,
  };
});
vi.mock("@/lib/prize-pools/ranking", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/prize-pools/ranking")>();
  return {
    ...actual,
    getTopCommentersForPool: mocks.getTopCommentersForPool,
  };
});
vi.mock("@/lib/privy-server-wallets", () => ({
  getPrivySolanaServerWallet: mocks.getPrivySolanaServerWallet,
  signAndSendSolanaTxViaPrivy: mocks.signAndSendSolanaTxViaPrivy,
}));
vi.mock("@/lib/protocol/worldid", () => ({
  verifyWorldIdCloudProof: mocks.verifyWorldIdCloudProof,
}));
vi.mock("@/lib/protocol/identity", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/protocol/identity")>();
  return {
    ...actual,
    linkWalletToUser: mocks.linkWalletToUser,
  };
});
vi.mock("@/lib/protocol/ipfs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/protocol/ipfs")>();
  return {
    ...actual,
    pinJsonObject: mocks.pinJsonObject,
    fetchCommentObjectByCid: vi.fn(async () => null),
  };
});
vi.mock("@/lib/protocol/committer", () => ({
  anchorSolanaMemo: mocks.anchorSolanaMemo,
  anchorDailyTallyReceipt: vi.fn(async () => null),
}));
vi.mock("@/lib/protocol/arweave", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/protocol/arweave")>();
  return {
    ...actual,
    uploadJsonToArweave: mocks.uploadJsonToArweave,
  };
});
vi.mock("@/lib/streak", () => ({
  computeUserStreaksBatch: mocks.computeUserStreaksBatch,
}));

import { POST as postPoolDonate } from "@/app/api/pools/donate/route";
import { POST as postAdminSplitterInit } from "@/app/api/admin/splitter/init/route";
import { GET as getWalletsMe, OPTIONS as optionsWalletsMe } from "@/app/api/wallets/me/route";
import {
  PUT as putTipDest,
  OPTIONS as optionsTipDest,
} from "@/app/api/wallets/me/tip-destination/route";
import { GET as getMeRoute } from "@/app/api/me/route";
import { POST as postWorldIdConfirm } from "@/app/api/v1/humanity/worldid/confirm/route";
import { GET as getRecentCommentsRoute } from "@/app/api/v1/apps/[appId]/comments/recent/route";
import { GET as getCommentProofRoute } from "@/app/api/v1/comment/[commentId]/proof/route";
import { GET as getCommentRoute } from "@/app/api/v1/comment/[commentId]/route";
import { GET as getUserBadgesRoute } from "@/app/api/v1/users/[username]/badges/route";
import { GET as getUserCommentsRoute } from "@/app/api/users/[username]/comments/route";
import { GET as getReputationRoute } from "@/app/api/v1/reputation/[wallet]/route";
import { distributePoolForEpoch } from "@/lib/prize-pools/service";
import {
  addSolanaPoolDonationLegsToTx,
  computeSolanaPoolDonationLegs,
} from "@/lib/prize-pools/solana-donation-legs";
import { createAndAnchorReputationSnapshot } from "@/lib/protocol/reputation-snapshot";
import { verifyL2SyncBearer } from "@/lib/protocol/reputation";
import { buildContentSecurityPolicy } from "@/middleware";
import {
  buildValidatedFtdpInitConfig,
  FTDP_SNIPPET_INTEGRITY,
  FTDP_SNIPPET_URL,
  hasBrowserPrivacySignal,
  isSensitiveFtdpRoute,
} from "@/components/ftdp-compliance-script";
import { v1CorsHeaders } from "@/lib/protocol/cors";
import { getUserPublicProfile } from "@/lib/user-comment-history";
import {
  getCommentById,
  getRecentComments,
  getThreadByTargetHash,
} from "@/lib/protocol/service";
import { Transaction } from "@solana/web3.js";

const REPO_ROOT = process.cwd();

describe("2026-12-30 Audit Remediation — comment-protocol L1 (14 findings)", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.prisma.$transaction.mockReset();
    mocks.prisma.user.findMany.mockReset();
    mocks.prisma.comment.groupBy.mockReset();
    mocks.prisma.protocolComment.findMany.mockReset();
    mocks.prisma.protocolComment.groupBy.mockReset();
    mocks.initializeSolanaMultiSplitterPool.mockReset();
    mocks.fetchOnChainPrizePoolState.mockReset();
    mocks.verifySolanaUsdcDeposit.mockReset();
    mocks.computeUserBadges.mockReset();
    mocks.getAuthedDbUser.mockReset();
    mocks.getAuthedPrivyUser.mockReset();
    afterCallbacks.length = 0;
    process.env = { ...originalEnv };
    mocks.prisma.user.findMany.mockResolvedValue([]);
    mocks.prisma.comment.findMany.mockResolvedValue([]);
    mocks.prisma.comment.groupBy.mockResolvedValue([]);
    mocks.prisma.meme.groupBy.mockResolvedValue([]);
    mocks.prisma.protocolComment.findMany.mockResolvedValue([]);
    mocks.prisma.protocolComment.groupBy.mockResolvedValue([]);
    mocks.prisma.protocolIpfsBlob.findMany.mockResolvedValue([]);
    mocks.prisma.protocolStakedClaim.findMany.mockResolvedValue([]);
    mocks.prisma.prizePoolDonation.findFirst.mockResolvedValue(null);
    mocks.prisma.prizePoolDonation.findUnique.mockResolvedValue(null);
    mocks.prisma.userWalletLedger.findUnique.mockResolvedValue(null);
    mocks.prisma.protocolRevenueEvent.findUnique.mockResolvedValue(null);
    mocks.computeAuthorBadgeSummariesBatch.mockResolvedValue(new Map());
    mocks.computeUserStreaksBatch.mockResolvedValue(new Map());
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    process.env = { ...originalEnv };
  });

  it("H-5a: POST /api/pools/donate schedules initializeSolanaMultiSplitterPool in after() for direct-PDA deposits and < $1 shared-treasury deposits", async () => {
    process.env.NEXT_PUBLIC_SOLANA_PRIZE_SPLITTER_PROGRAM_ID =
      Keypair.generate().publicKey.toBase58();
    const donor = Keypair.generate().publicKey.toBase58();

    // Direct 2-leg PDA board deposit
    mocks.prisma.prizePool.findUnique.mockResolvedValue(null);
    mocks.prisma.prizePool.create.mockResolvedValue({
      id: "pool_nature",
      topicType: "board",
      topicKey: "topnews:nature",
      dailyDistributionBps: 100,
      solanaSplitterPda: null,
      solanaReserveAddress: null,
      solanaBalanceMicroUsdc: BigInt(0),
      ethBalanceMicroUsdc: BigInt(0),
    });
    mocks.prisma.$transaction.mockImplementationOnce(async (fn: (tx: typeof mocks.prisma) => Promise<unknown>) =>
      fn({
        ...mocks.prisma,
        $executeRaw: vi.fn(async () => 1),
        prizePoolDonation: {
          ...mocks.prisma.prizePoolDonation,
          findFirst: vi.fn(async () => null),
          create: vi.fn(async ({ data }) => ({ id: "don_1", ...data })),
        },
        prizePool: {
          ...mocks.prisma.prizePool,
          update: vi.fn(async () => ({
            id: "pool_nature",
            topicType: "board",
            topicKey: "topnews:nature",
            dailyDistributionBps: 100,
            solanaSplitterPda: null,
            solanaReserveAddress: null,
            solanaBalanceMicroUsdc: BigInt(9_650_000),
            ethBalanceMicroUsdc: BigInt(0),
          })),
        },
        protocolRevenueEvent: {
          findUnique: vi.fn(async () => null),
          create: vi.fn(async () => ({})),
        },
      } as unknown as typeof mocks.prisma),
    );
    // 1st call: shared treasury (not ok), 2nd call: revenue fee leg (ok), 3rd call: board PDA (ok)
    mocks.verifySolanaUsdcDeposit
      .mockResolvedValueOnce({ ok: false, error: "not sent to treasury" })
      .mockResolvedValueOnce({ ok: true, donorAddress: donor, amountMicroUsdc: BigInt(350_000) })
      .mockResolvedValueOnce({ ok: true, donorAddress: donor, amountMicroUsdc: BigInt(9_650_000) });
    mocks.getAuthedDbUser.mockResolvedValue(null);
    mocks.initializeSolanaMultiSplitterPool.mockResolvedValueOnce({
      splitterPda: "PdaSplitter111",
      reserveAuthorityPda: "PdaReserve111",
      reserveVaultAta: "Ata111",
      splitterVaultAta: "Ata222",
      txSig: "initSig1",
    });

    const resDirect = await postPoolDonate(
      new NextRequest("https://www.commentprotocol.com/api/pools/donate", {
        method: "POST",
        headers: {
          Origin: "https://www.commentprotocol.com",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          topicType: "board",
          topicKey: "topnews:nature",
          chain: "solana",
          txHash: "DirectPdaTxSig111111111111111111111111111111",
        }),
      }),
    );
    expect(resDirect.status).toBe(200);
    expect(afterCallbacks).toHaveLength(1);
    await afterCallbacks[0]();
    expect(mocks.initializeSolanaMultiSplitterPool).toHaveBeenCalledWith(
      expect.objectContaining({
        topicType: "board",
        topicKey: "topnews:nature",
        dailyBps: 100,
      }),
    );

    // Sub-$1.00 shared-treasury board deposit skips forwarding but still schedules initializeSolanaMultiSplitterPool
    afterCallbacks.length = 0;
    mocks.initializeSolanaMultiSplitterPool.mockClear();
    mocks.verifySolanaUsdcDeposit
      .mockResolvedValueOnce({ ok: true, donorAddress: donor, amountMicroUsdc: BigInt(500_000) })
      .mockResolvedValueOnce({ ok: false, error: "no separate fee leg" });
    mocks.getAuthedDbUser.mockResolvedValueOnce({
      id: "u_donor",
      walletAddress: donor,
      ethWalletAddress: null,
      privyDid: "did:privy:donor",
    });
    mocks.prisma.prizePool.findUnique.mockResolvedValueOnce(null);
    mocks.prisma.prizePool.create.mockResolvedValueOnce({
      id: "pool_small",
      topicType: "board",
      topicKey: "topnews:nature",
      dailyDistributionBps: 100,
      solanaSplitterPda: "PdaSplitter111",
      solanaReserveAddress: "PdaReserve111",
      solanaBalanceMicroUsdc: BigInt(0),
      ethBalanceMicroUsdc: BigInt(0),
    });
    mocks.prisma.$transaction.mockImplementationOnce(async (fn: (tx: typeof mocks.prisma) => Promise<unknown>) =>
      fn({
        ...mocks.prisma,
        $executeRaw: vi.fn(async () => 1),
        prizePoolDonation: {
          ...mocks.prisma.prizePoolDonation,
          findFirst: vi.fn(async () => null),
          create: vi.fn(async ({ data }) => ({ id: "don_2", ...data })),
        },
        prizePool: {
          ...mocks.prisma.prizePool,
          update: vi.fn(async () => ({
            id: "pool_small",
            topicType: "board",
            topicKey: "topnews:nature",
            dailyDistributionBps: 100,
            solanaSplitterPda: "PdaSplitter111",
            solanaReserveAddress: "PdaReserve111",
            solanaBalanceMicroUsdc: BigInt(482_500),
            ethBalanceMicroUsdc: BigInt(0),
          })),
        },
        protocolRevenueEvent: {
          findUnique: vi.fn(async () => null),
          create: vi.fn(async () => ({})),
        },
      } as unknown as typeof mocks.prisma),
    );
    mocks.initializeSolanaMultiSplitterPool.mockResolvedValueOnce({
      splitterPda: "PdaSplitter111",
      reserveAuthorityPda: "PdaReserve111",
      reserveVaultAta: "Ata111",
      splitterVaultAta: "Ata222",
      txSig: "initSig2",
    });

    const resSmall = await postPoolDonate(
      new NextRequest("https://www.commentprotocol.com/api/pools/donate", {
        method: "POST",
        headers: {
          Origin: "https://www.commentprotocol.com",
          Authorization: "Bearer tok",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          topicType: "board",
          topicKey: "topnews:nature",
          chain: "solana",
          txHash: "SmallTreasuryTxSig111111111111111111111111111",
        }),
      }),
    );
    expect(resSmall.status).toBe(200);
    expect(afterCallbacks).toHaveLength(1);
    await afterCallbacks[0]();
    expect(mocks.initializeSolanaMultiSplitterPool).toHaveBeenCalledTimes(1);
  });

  it("H-5b: distributePoolForEpoch lazily initializes an uninitialized PDA when reserveVaultBalance > 0n", async () => {
    const winnerWallet = Keypair.generate().publicKey.toBase58();
    const operatorAddr = Keypair.generate().publicKey.toBase58();
    mocks.prisma.prizePool.findUnique.mockResolvedValueOnce({
      id: "pool_lazy",
      topicType: "board",
      topicKey: "topnews:nature",
      dailyDistributionBps: 100,
      topN: 30,
      solanaBalanceMicroUsdc: BigInt(100_000_000),
      ethBalanceMicroUsdc: BigInt(0),
      solanaSplitterPda: "PdaBefore",
      solanaReserveAddress: "ResBefore",
    });
    mocks.prisma.prizePoolDistribution.findUnique.mockResolvedValueOnce(null);
    mocks.getTopCommentersForPool.mockResolvedValueOnce([
      {
        rank: 1,
        userId: "u_win",
        username: "winner",
        score: 10,
        commentCount: 2,
        shareBps: 333,
        preferredPayoutChain: "solana",
        walletAddress: winnerWallet,
        ethWalletAddress: null,
      },
    ]);
    mocks.prisma.reputationSnapshot.findUnique.mockResolvedValueOnce(null);
    mocks.prisma.user.findMany.mockResolvedValueOnce([
      {
        id: "u_win",
        walletAddress: winnerWallet,
        ethWalletAddress: null,
        humanityVerified: true,
        humanityExpiresAt: null,
        gitcoinVerified: false,
        gitcoinExpiresAt: null,
        worldIdNullifier: null,
      },
    ]);
    // 1st fetchOnChainPrizePoolState: !exists with pre-funded reserveVaultBalance > 0n
    // 2nd fetchOnChainPrizePoolState (post lazy init): exists = true!
    mocks.fetchOnChainPrizePoolState
      .mockResolvedValueOnce({
        exists: false,
        splitterPda: "PdaAfter",
        poolState: null,
        reserveVaultBalance: BigInt(100_000_000),
        operatorAddress: operatorAddr,
      })
      .mockResolvedValueOnce({
        exists: true,
        splitterPda: "PdaAfter",
        poolState: {
          owner: operatorAddr,
          dailyBps: 100,
          lastDripTs: BigInt(0),
          totalShares: BigInt(0),
          totalWithdrawn: BigInt(0),
          lastRecordedTotalReceived: BigInt(0),
          lastRecordedRps: BigInt(0),
        },
        reserveVaultBalance: BigInt(100_000_000),
        operatorAddress: operatorAddr,
      });
    mocks.initializeSolanaMultiSplitterPool.mockResolvedValueOnce({
      splitterPda: "PdaAfter",
      reserveAuthorityPda: "ResAfter",
      reserveVaultAta: "Ata1",
      splitterVaultAta: "Ata2",
      txSig: "lazyInitTxSig",
    });
    mocks.prisma.prizePool.update.mockResolvedValue({
      id: "pool_lazy",
      solanaBalanceMicroUsdc: BigInt(99_966_667),
      ethBalanceMicroUsdc: BigInt(0),
    });
    let createdStatus = "";
    mocks.prisma.$transaction.mockImplementation(async (fn: (tx: typeof mocks.prisma) => Promise<unknown>) =>
      fn({
        ...mocks.prisma,
        prizePoolDistribution: {
          ...mocks.prisma.prizePoolDistribution,
          create: vi.fn(async ({ data }) => {
            createdStatus = data.status;
            return { id: "dist_1", ...data };
          }),
          update: vi.fn(async () => ({})),
        },
        prizePoolEarning: {
          ...mocks.prisma.prizePoolEarning,
          createMany: vi.fn(async () => ({ count: 1 })),
          updateMany: vi.fn(async () => ({ count: 1 })),
        },
        prizePool: {
          ...mocks.prisma.prizePool,
          update: vi.fn(async () => ({
            id: "pool_lazy",
            solanaBalanceMicroUsdc: BigInt(99_966_667),
            ethBalanceMicroUsdc: BigInt(0),
          })),
        },
      } as unknown as typeof mocks.prisma),
    );
    mocks.syncSolanaMultiSplitterDaily.mockResolvedValueOnce({
      txSig: "dripTxSig",
      splitterPda: "PdaAfter",
    });

    const res = await distributePoolForEpoch("pool_lazy", "2026-12-30");
    expect(res.status).toBe("distributed");
    expect(mocks.initializeSolanaMultiSplitterPool).toHaveBeenCalledWith(
      expect.objectContaining({
        topicType: "board",
        topicKey: "topnews:nature",
      }),
    );
    expect(createdStatus).toBe("pending_sync");
    expect(mocks.syncSolanaMultiSplitterDaily).toHaveBeenCalledTimes(1);
  });

  it("H-5c: POST /api/admin/splitter/init migrateExisting checks pools where solanaSplitterPda != null if uninitialized on-chain", async () => {
    process.env.PROTOCOL_ADMIN_SECRET = "super-secret-admin-token-for-test-1234";
    process.env.NEXT_PUBLIC_SOLANA_PRIZE_SPLITTER_PROGRAM_ID =
      Keypair.generate().publicKey.toBase58();
    const adminAddr = Keypair.generate().publicKey.toBase58();
    mocks.getPrivySolanaServerWallet.mockReturnValue({ address: adminAddr, id: "w_admin" });
    mocks.ensureProtocolConfigInitialized.mockResolvedValueOnce({
      configPda: new PublicKey(adminAddr),
      initTxSig: null,
    });
    mocks.prisma.prizePool.findMany.mockResolvedValueOnce([
      { id: "p_uninit", topicType: "board", topicKey: "topnews:nature" },
      { id: "p_done", topicType: "board", topicKey: "topnews:crypto" },
    ]);
    mocks.prisma.$transaction
      .mockImplementationOnce(async (fn: (tx: typeof mocks.prisma) => Promise<unknown>) =>
        fn({
          ...mocks.prisma,
          $queryRaw: vi.fn(async () => [{ locked: true }]),
          prizePool: {
            ...mocks.prisma.prizePool,
            findUnique: vi.fn(async () => ({
              id: "p_uninit",
              topicType: "board",
              topicKey: "topnews:nature",
              dailyDistributionBps: 100,
              solanaSplitterPda: "PreStampedPda1",
              solanaBalanceMicroUsdc: BigInt(5_000_000),
            })),
            update: vi.fn(async () => ({})),
          },
        } as unknown as typeof mocks.prisma),
      )
      .mockImplementationOnce(async (fn: (tx: typeof mocks.prisma) => Promise<unknown>) =>
        fn({
          ...mocks.prisma,
          $queryRaw: vi.fn(async () => [{ locked: true }]),
          prizePool: {
            ...mocks.prisma.prizePool,
            findUnique: vi.fn(async () => ({
              id: "p_done",
              topicType: "board",
              topicKey: "topnews:crypto",
              dailyDistributionBps: 100,
              solanaSplitterPda: "AlreadyOnChainPda",
              solanaBalanceMicroUsdc: BigInt(5_000_000),
            })),
            update: vi.fn(async () => ({})),
          },
        } as unknown as typeof mocks.prisma),
      );
    mocks.fetchOnChainPrizePoolState
      .mockResolvedValueOnce({
        exists: false,
        splitterPda: "PreStampedPda1",
        poolState: null,
        reserveVaultBalance: BigInt(5_000_000),
        operatorAddress: adminAddr,
      })
      .mockResolvedValueOnce({
        exists: true,
        splitterPda: "AlreadyOnChainPda",
        poolState: null,
        reserveVaultBalance: BigInt(5_000_000),
        operatorAddress: adminAddr,
      });
    mocks.initializeSolanaMultiSplitterPool.mockResolvedValueOnce({
      splitterPda: "PreStampedPda1",
      reserveAuthorityPda: "ResAuth1",
      reserveVaultAta: "ResAta1",
      splitterVaultAta: "SplitAta1",
      txSig: "initOnlyTxSig",
    });

    const res = await postAdminSplitterInit(
      new Request("https://www.commentprotocol.com/api/admin/splitter/init", {
        method: "POST",
        headers: {
          Authorization: "Bearer super-secret-admin-token-for-test-1234",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ migrateExisting: true }),
      }),
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      migratedCount: number;
      skippedCount: number;
      migrated: Array<{ topicKey: string; txSig: string | null }>;
      skipped: Array<{ topicKey: string; reason: string }>;
    };
    expect(json.migratedCount).toBe(1);
    expect(json.migrated[0].topicKey).toBe("topnews:nature");
    expect(json.migrated[0].txSig).toBe("initOnlyTxSig");
    expect(json.skippedCount).toBe(1);
    expect(json.skipped[0]).toEqual({
      topicType: "board",
      topicKey: "topnews:crypto",
      reason: "already_migrated",
    });
  });

  it("H-6: Solana board donation plan sends 2-leg 96.5% reserve + 3.5% revenue transfers, while domain pools stay 1-leg", () => {
    const payer = Keypair.generate().publicKey;
    const mint = new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
    const boardPda = Keypair.generate().publicKey.toBase58();
    const revenueWallet = Keypair.generate().publicKey.toBase58();

    const boardLegs = computeSolanaPoolDonationLegs({
      topicType: "board",
      totalMicroUsdc: BigInt(25_000_000),
      solanaDepositOwner: boardPda,
      solanaRevenueAddress: revenueWallet,
      poolShareBps: 9650,
    });
    expect(boardLegs).toEqual([
      { owner: boardPda, amountMicroUsdc: BigInt(24_125_000), role: "pool" },
      { owner: revenueWallet, amountMicroUsdc: BigInt(875_000), role: "protocol_fee" },
    ]);

    const boardTx = addSolanaPoolDonationLegsToTx(new Transaction(), {
      payerPk: payer,
      mintPk: mint,
      legs: boardLegs,
    });
    // 2 instructions per leg (createATAIdempotent + transfer) = 4 instructions
    expect(boardTx.instructions).toHaveLength(4);

    const domainLegs = computeSolanaPoolDonationLegs({
      topicType: "domain",
      totalMicroUsdc: BigInt(25_000_000),
      solanaDepositOwner: boardPda,
      solanaRevenueAddress: revenueWallet,
      poolShareBps: 9650,
    });
    expect(domainLegs).toEqual([
      { owner: boardPda, amountMicroUsdc: BigInt(25_000_000), role: "pool" },
    ]);
  });

  it("H-7: Reputation snapshot selects worldIdNullifier and marks World ID-verified users (>= 100 comments) pohEligible: true with valid v1 leaf flags", async () => {
    const worldIdWallet = Keypair.generate().publicKey.toBase58();
    mocks.prisma.reputationSnapshot.findUnique.mockResolvedValueOnce(null);
    mocks.prisma.user.findMany.mockResolvedValueOnce([
      {
        id: "u_wid",
        username: "worldid_user",
        walletAddress: worldIdWallet,
        ethWalletAddress: null,
        karma: 50,
        protocolReputationScore: 10,
        reputationMicroUsdc: BigInt(0),
        humanityVerified: false,
        humanityExpiresAt: null,
        gitcoinVerified: false,
        gitcoinExpiresAt: null,
        worldIdNullifier: "0xworldidnullifierhash1234567890",
        og69Verified: false,
      },
    ]);
    // 120 web comments -> past 100-comment PoH threshold
    mocks.prisma.comment.groupBy.mockResolvedValueOnce([
      { userId: "u_wid", _count: { _all: 120 }, _sum: { score: 200 } },
    ]);
    mocks.pinJsonObject.mockResolvedValueOnce({ cid: "bafywidmanifestcid" });
    mocks.uploadJsonToArweave.mockResolvedValueOnce({ txId: null });
    mocks.anchorSolanaMemo.mockResolvedValueOnce({ txSignature: "5AnchorWidSig", slot: 12345 });

    let persistedEntries: Array<Record<string, unknown>> = [];
    mocks.prisma.reputationSnapshot.create.mockResolvedValueOnce({
      id: "snap_wid",
      epochDate: "2026-12-30",
      epochYyyymmdd: 20261230,
      reputationRoot: "a".repeat(64),
      leafCount: 1,
      totalKarma: BigInt(60),
      totalReputationMicroUsdc: BigInt(0),
      manifestCid: "bafywidmanifestcid",
      manifestCidHash: "b".repeat(64),
      arweaveTxId: null,
      solanaTxSig: null,
      solanaSlot: null,
      onChainSnapshotPda: null,
      status: "persisting",
      createdAt: new Date(),
    });
    const captureEntries = vi.fn(async (args?: { data: Array<Record<string, unknown>> }) => {
      persistedEntries = args?.data ?? [];
      return { count: persistedEntries.length };
    });
    mocks.prisma.reputationSnapshotEntry.createMany.mockImplementation(captureEntries);
    mocks.prisma.$transaction.mockImplementation(async (fn: (tx: typeof mocks.prisma) => Promise<unknown>) =>
      fn({
        ...mocks.prisma,
        reputationSnapshotEntry: {
          ...mocks.prisma.reputationSnapshotEntry,
          createMany: captureEntries,
        },
      } as unknown as typeof mocks.prisma),
    );
    mocks.prisma.reputationSnapshotEntry.count.mockResolvedValueOnce(1);
    mocks.prisma.reputationSnapshot.update.mockImplementationOnce(async ({ data }) => ({
      id: "snap_wid",
      epochDate: "2026-12-30",
      epochYyyymmdd: 20261230,
      reputationRoot: "a".repeat(64),
      leafCount: 1,
      totalKarma: BigInt(60),
      totalReputationMicroUsdc: BigInt(0),
      manifestCid: "bafywidmanifestcid",
      manifestCidHash: "b".repeat(64),
      arweaveTxId: null,
      solanaTxSig: data.solanaTxSig,
      solanaSlot: data.solanaSlot,
      onChainSnapshotPda: null,
      status: data.status,
      createdAt: new Date(),
    }));

    await createAndAnchorReputationSnapshot("2026-12-30");

    expect(mocks.prisma.user.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({ worldIdNullifier: true }),
      }),
    );
    expect(persistedEntries).toHaveLength(1);
    expect(persistedEntries[0].pohEligible).toBe(true);
    expect(persistedEntries[0].humanityVerified).toBe(true);
    const decodedLeaf = decodeReputationLeafV1(String(persistedEntries[0].leafHex));
    expect(decodedLeaf.pohEligible).toBe(true);
    expect(decodedLeaf.commentCount).toBe(120);
  });

  it("H-8: verifyL2SyncBearer accepts TOPNEWS_L2_SYNC_SECRET so /api/v1/reputation/[wallet] returns full L2 passport fields", async () => {
    delete process.env.L2_RANKING_SYNC_SECRET;
    delete process.env.L2_SYNC_SECRET;
    process.env.TOPNEWS_L2_SYNC_SECRET = "topnews-l2-sync-secret-at-least-24-chars";

    expect(verifyL2SyncBearer(`Bearer ${process.env.TOPNEWS_L2_SYNC_SECRET}`)).toBe(true);
    expect(verifyL2SyncBearer("Bearer wrong-secret-that-is-also-long-enough")).toBe(false);

    const solWallet = Keypair.generate().publicKey.toBase58();
    mocks.prisma.user.findFirst.mockResolvedValueOnce({
      id: "u_rep",
      username: "alice",
      walletAddress: solWallet,
      ethWalletAddress: "0x1111111111111111111111111111111111111111",
      karma: 10,
      protocolReputationScore: 5,
      agentReputationScore: 0,
      reputationMicroUsdc: BigInt(0),
      humanityTier: 3,
      humanityVerified: true,
      humanityExpiresAt: null,
      humanityAppScopedUserId: "hum-scoped-123",
      gitcoinVerified: true,
      gitcoinExpiresAt: null,
      gitcoinPassportAddress: "0x2222222222222222222222222222222222222222",
      gitcoinScore: 25,
      og69Verified: false,
      categoryReputation: {},
      createdAt: new Date("2026-01-01T00:00:00Z"),
    });
    mocks.computeUserBadges.mockResolvedValueOnce({
      badges: [],
      totalComments: 12,
      streakDays: 3,
      humanityVerified: true,
      humanityVerifiedAt: null,
      humanityConfigured: true,
      gitcoinVerified: true,
      gitcoinScore: 25,
      gitcoinVerifiedAt: null,
      gitcoinConfigured: true,
      og69Verified: false,
      reputationUsdc: 0,
      twitterConnected: false,
      twitterUsername: null,
    });
    mocks.prisma.protocolComment.count.mockResolvedValueOnce(12);

    const res = await getReputationRoute(
      new NextRequest(`https://www.commentprotocol.com/api/v1/reputation/${solWallet}`, {
        headers: { Authorization: `Bearer ${process.env.TOPNEWS_L2_SYNC_SECRET}` },
      }),
      { params: Promise.resolve({ wallet: solWallet }) },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.ethWalletAddress).toBe("0x1111111111111111111111111111111111111111");
    expect(body.gitcoinPassportAddress).toBe("0x2222222222222222222222222222222222222222");
    expect(body.humanityAppScopedUserId).toBe("hum-scoped-123");
  });

  it("H-19 & H-20: Production CSP drops 'unsafe-eval' and third-party FTDP; self-hosted FTDP bundle matches hardcoded SHA-384 SRI with LF endings, disables forms/cookies/cookieBridge, suppresses sensitive routes, honors GPC/DNT, and calls setConsent('0') in storage listener", () => {
    const prodCsp = buildContentSecurityPolicy("/pools", true);
    expect(prodCsp).not.toContain("'unsafe-eval'");
    expect(prodCsp).not.toContain("https://fairtradedata.org/sdk/ftdp-snippet.js");
    const devCsp = buildContentSecurityPolicy("/pools", false);
    expect(devCsp).toContain("'unsafe-eval'");

    // H-20: Self-hosted bundle + SRI + .gitattributes
    expect(FTDP_SNIPPET_URL).toBe("/sdk/ftdp-snippet-v1.7.0-r3.js");
    expect(FTDP_SNIPPET_INTEGRITY).toBe(
      "sha384-TQpaIegEO05rEwjAVGKagltEUkzUN2rWTXE3Vktopu9egvzS5kF8a7q2uHlJSk1I",
    );
    const bundlePath = path.join(REPO_ROOT, "public/sdk/ftdp-snippet-v1.7.0-r3.js");
    const bundleBytes = fs.readFileSync(bundlePath);
    expect(bundleBytes.includes(13)).toBe(false); // strict LF
    const actualIntegrity = `sha384-${crypto.createHash("sha384").update(bundleBytes).digest("base64")}`;
    expect(actualIntegrity).toBe(FTDP_SNIPPET_INTEGRITY);

    const gitattributes = fs.readFileSync(path.join(REPO_ROOT, ".gitattributes"), "utf8");
    expect(gitattributes).toContain("public/sdk/*.js");
    expect(gitattributes).toContain("eol=lf");

    // Config hardening
    const cfg = buildValidatedFtdpInitConfig();
    expect(cfg.cookieBridge).toBe(false);
    expect(cfg.autoCapture.forms).toBe(false);
    expect(cfg.autoCapture.cookies).toBe(false);
    expect(cfg.autoCapture.ecommerce).toBe(false);

    // Sensitive route suppression & GPC/DNT detection
    expect(isSensitiveFtdpRoute("/profile")).toBe(true);
    expect(isSensitiveFtdpRoute("/profile/settings")).toBe(true);
    expect(isSensitiveFtdpRoute("/humanity")).toBe(true);
    expect(isSensitiveFtdpRoute("/humanity/callback")).toBe(true);
    expect(isSensitiveFtdpRoute("/pools")).toBe(false);
    expect(hasBrowserPrivacySignal({ globalPrivacyControl: true }, {})).toBe(true);
    expect(hasBrowserPrivacySignal({ doNotTrack: "1" }, {})).toBe(true);
    expect(hasBrowserPrivacySignal({ globalPrivacyControl: false, doNotTrack: "0" }, {})).toBe(false);

    // Cross-tab storage listener revokes consent via setConsent("0")
    const ftdpSrc = fs.readFileSync(
      path.join(REPO_ROOT, "src/components/ftdp-compliance-script.tsx"),
      "utf8",
    );
    expect(ftdpSrc).toContain('ftdp.setConsent("0")');
    expect(ftdpSrc).toContain("integrity={FTDP_SNIPPET_INTEGRITY}");
  });

  it("H-21: Production CORS fails closed when EXTENSION_ALLOWED_ORIGINS is unset (Chrome & Firefox) and wallet/donate routes enforce firstPartyCorsHeaders", async () => {
    const chromeExt = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";
    const mozExt = "moz-extension://12345678-1234-1234-1234-123456789abc";
    const firstParty = "https://www.commentprotocol.com";

    vi.stubEnv("NODE_ENV", "production");
    delete process.env.EXTENSION_ALLOWED_ORIGINS;

    const hChrome = v1CorsHeaders(chromeExt) as Record<string, string>;
    const hMoz = v1CorsHeaders(mozExt) as Record<string, string>;
    expect(hChrome["Access-Control-Allow-Origin"]).toBeUndefined();
    expect(hMoz["Access-Control-Allow-Origin"]).toBeUndefined();

    // When explicitly pinned, only the pinned origin is allowed
    process.env.EXTENSION_ALLOWED_ORIGINS = chromeExt;
    expect((v1CorsHeaders(chromeExt) as Record<string, string>)["Access-Control-Allow-Origin"]).toBe(
      chromeExt,
    );
    expect((v1CorsHeaders(mozExt) as Record<string, string>)["Access-Control-Allow-Origin"]).toBeUndefined();

    // wallets/me, wallets/me/tip-destination, and pools/donate reject even pinned extension origins
    const optWallet = await optionsWalletsMe(
      new NextRequest("https://www.commentprotocol.com/api/wallets/me", {
        method: "OPTIONS",
        headers: { Origin: chromeExt },
      }),
    );
    expect(optWallet.headers.get("Access-Control-Allow-Origin")).toBeNull();

    mocks.getAuthedDbUser.mockResolvedValueOnce(null);
    const getWalletRes = await getWalletsMe(
      new NextRequest("https://www.commentprotocol.com/api/wallets/me", {
        headers: { Origin: chromeExt },
      }),
    );
    expect(getWalletRes.headers.get("Access-Control-Allow-Origin")).toBeNull();

    const optTipDest = await optionsTipDest(
      new NextRequest("https://www.commentprotocol.com/api/wallets/me/tip-destination", {
        method: "OPTIONS",
        headers: { Origin: chromeExt },
      }),
    );
    expect(optTipDest.headers.get("Access-Control-Allow-Origin")).toBeNull();

    mocks.getAuthedDbUser.mockResolvedValueOnce(null);
    const putTipDestRes = await putTipDest(
      new NextRequest("https://www.commentprotocol.com/api/wallets/me/tip-destination", {
        method: "PUT",
        headers: { Origin: firstParty, "Content-Type": "application/json" },
        body: JSON.stringify({ tipDestination: "tip_jar" }),
      }),
    );
    expect(putTipDestRes.headers.get("Access-Control-Allow-Origin")).toBe(firstParty);

    const donateExtRes = await postPoolDonate(
      new NextRequest("https://www.commentprotocol.com/api/pools/donate", {
        method: "POST",
        headers: { Origin: chromeExt, "Content-Type": "application/json" },
        body: JSON.stringify({ topicType: "invalid" }),
      }),
    );
    expect(donateExtRes.headers.get("Access-Control-Allow-Origin")).toBeNull();
  });

  it("M-28: getUserPublicProfile merges non-hidden protocolComment rows (excluding private boards) and user/[username]/page.tsx renders OG69-boosted reputationUsdc", async () => {
    mocks.prisma.user.findUnique.mockResolvedValueOnce({
      id: "u_hist",
      username: "alice",
      about: "hi",
      karma: 42,
      reputationMicroUsdc: BigInt(0),
      walletAddress: "Wallet1111111111111111111111111111111111111",
      ethWalletAddress: null,
      createdAt: new Date("2026-01-01T00:00:00Z"),
    });
    mocks.prisma.comment.findMany.mockResolvedValueOnce([
      {
        id: "web_1",
        body: "Legacy web comment",
        createdAt: new Date("2026-12-20T00:00:00Z"),
        score: 3,
        parentId: null,
        pageUrl: null,
        domainId: "dom_1",
        memeId: null,
        podcastId: null,
        mapPlaceId: null,
        starObjectId: null,
        kalshiMarketId: null,
        chainTransactionId: null,
        domain: { hostname: "example.com" },
        meme: null,
        podcast: null,
        mapPlace: null,
        starObject: null,
        kalshiMarket: null,
        chainTransaction: null,
      },
    ]);
    mocks.prisma.protocolComment.findMany.mockResolvedValueOnce([
      {
        id: "proto_pub_1",
        body: "TopNews L1 comment",
        createdAt: new Date("2026-12-29T00:00:00Z"),
        score: 7,
        parentId: null,
        appId: "topnews",
        targetType: "url",
        targetId: "https://topnews.network/crypto/item/123",
        categoryTag: "Crypto",
      },
      {
        id: "proto_priv_1",
        body: "Secret gated board comment",
        createdAt: new Date("2026-12-30T00:00:00Z"),
        score: 99,
        parentId: null,
        appId: "topnews",
        targetType: "url",
        targetId: "https://topnews.network/a-rich-mans-news/item/999",
        categoryTag: "a-rich-mans-news",
      },
    ]);
    mocks.computeUserBadges.mockResolvedValueOnce({
      badges: [],
      totalComments: 2,
      streakDays: 2,
      humanityVerified: true,
      humanityVerifiedAt: null,
      humanityConfigured: true,
      gitcoinVerified: false,
      gitcoinScore: null,
      gitcoinVerifiedAt: null,
      gitcoinConfigured: true,
      og69Verified: true,
      reputationUsdc: 100000,
      twitterConnected: false,
      twitterUsername: null,
    });

    const profile = await getUserPublicProfile("alice");
    expect(profile).not.toBeNull();
    expect(profile!.reputationUsdc).toBe(100000);
    expect(profile!.comments.map((c) => c.id)).toEqual(["proto_pub_1", "web_1"]);
    expect(profile!.comments[0].threadUrl).toContain("https://topnews.network/crypto/item/123");

    const pageSrc = fs.readFileSync(
      path.join(REPO_ROOT, "src/app/(shell)/user/[username]/page.tsx"),
      "utf8",
    );
    expect(pageSrc).toContain("profile.reputationUsdc");
    expect(pageSrc).not.toContain("formatMicroUsdc(profile.reputationMicroUsdc)");
  });

  it("M-29 & L-11: getRecentComments pre-slices before hydration, resolves legacy signedCreatedAt, emits unprefixed badge aliases, and returns treeSize across buildTree/getCommentById/getRecentComments/proof", async () => {
    const wLow = Keypair.generate().publicKey.toBase58();
    const wHigh = Keypair.generate().publicKey.toBase58();
    const lowRow = {
      id: "c_low",
      authorWallet: wLow,
      userId: "u_low",
      parentId: null,
      body: "Low rep",
      createdAt: new Date("2026-12-30T10:00:00Z"),
      score: 1,
      targetId: "https://topnews.network/crypto/item/1",
      targetHash: "a".repeat(64),
      categoryTag: "Crypto",
      cid: "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
      cidHash: "c".repeat(64),
      signature: "sig",
      nonce: "n1",
      client: "topnews",
      signedCreatedAt: null,
      commitmentStatus: "committed",
      onChainBatchId: BigInt(7),
      commitTxSignature: "tx1",
      leafIndex: 0,
      leafHash: "d".repeat(64),
      merkleRoot: "e".repeat(64),
      merkleProof: ["f".repeat(64)],
      arweaveTxId: null,
      source: "api",
      forceIncludeTxSig: null,
      protocolBatch: { arweaveTxId: "ar1", leafCount: 16 },
      user: {
        humanityTier: 1,
        protocolReputationScore: 5,
        walletAddress: wLow,
        ethWalletAddress: null,
      },
    };
    const highRow = {
      ...lowRow,
      id: "c_high",
      authorWallet: wHigh,
      userId: "u_high",
      body: "High rep",
      cid: "bafybeihighrepcid111111111111111111111111111111111111111111",
      leafIndex: 2,
      protocolBatch: { arweaveTxId: "ar2", leafCount: 32 },
      user: {
        humanityTier: 3,
        protocolReputationScore: 999,
        walletAddress: wHigh,
        ethWalletAddress: null,
      },
    };

    // 1st protocolComment.findMany = main query; 2nd = reply rows for slicedRows
    mocks.prisma.protocolComment.findMany
      .mockResolvedValueOnce([lowRow, highRow])
      .mockResolvedValueOnce([]);
    mocks.prisma.user.findMany.mockResolvedValueOnce([
      { id: "u_high", username: "whale", walletAddress: wHigh, ethWalletAddress: null },
    ]);
    mocks.prisma.protocolIpfsBlob.findMany.mockResolvedValueOnce([
      {
        cid: highRow.cid,
        json: JSON.stringify({ created_at: "2026-12-30T09:59:59.000Z" }),
      },
    ]);
    mocks.computeAuthorBadgeSummariesBatch.mockResolvedValueOnce(
      new Map([
        [
          "u_high",
          {
            badges: [{ id: "og69", emoji: "👑", label: "OG69" }],
            streakDays: 14,
            humanityVerified: true,
            gitcoinVerified: false,
            og69Verified: true,
            reputationUsdc: 100500,
          },
        ],
      ]),
    );

    const recent = await getRecentComments({
      appId: "topnews",
      sort: "reputation",
      limit: 1,
      page: 1,
    });
    expect(recent).toHaveLength(1);
    expect(recent[0]._id).toBe("c_high");
    // Pre-sliced BEFORE hydration: badge summary only asked for 1 sliced row, not 2!
    expect(mocks.computeAuthorBadgeSummariesBatch).toHaveBeenCalledWith(
      [{ userId: "u_high", walletAddress: wHigh }],
      { includePrivy: false },
    );
    // Legacy signedCreatedAt resolved from protocolIpfsBlob
    expect(recent[0].signedCreatedAt).toBe("2026-12-30T09:59:59.000Z");
    // Both author* and unprefixed aliases exposed
    expect(recent[0].authorHumanityVerified).toBe(true);
    expect(recent[0].humanityVerified).toBe(true);
    expect(recent[0].authorOg69Verified).toBe(true);
    expect(recent[0].og69Verified).toBe(true);
    expect(recent[0].authorStreakDays).toBe(14);
    expect(recent[0].streakDays).toBe(14);
    expect(recent[0].authorReputationUsdc).toBe(100500);
    expect(recent[0].reputationUsdc).toBe(100500);
    // L-11 treeSize
    expect(recent[0].treeSize).toBe(32);

    // L-11 on buildTree (getThreadByTargetHash) and getCommentById
    const fullRow = {
      ...highRow,
      appId: "topnews",
      targetType: "url",
      bodyFormat: "plain",
      upvotes: 1,
      downvotes: 0,
      hidden: false,
      commentKind: "human",
      agentDid: null,
      authorDeletedAt: null,
    };
    mocks.prisma.protocolComment.findMany.mockResolvedValueOnce([fullRow]);
    mocks.prisma.user.findMany.mockResolvedValueOnce([]);
    mocks.prisma.protocolIpfsBlob.findMany.mockResolvedValueOnce([]);
    const tree = await getThreadByTargetHash("topnews", "a".repeat(64));
    expect(tree[0].treeSize).toBe(32);

    mocks.prisma.protocolComment.findUnique.mockResolvedValueOnce(fullRow);
    mocks.prisma.protocolComment.findMany.mockResolvedValueOnce([]);
    mocks.prisma.user.findMany.mockResolvedValueOnce([]);
    mocks.prisma.protocolIpfsBlob.findMany.mockResolvedValueOnce([]);
    const single = await getCommentById("c_high");
    expect(single?.treeSize).toBe(32);

    // L-11 on /proof
    mocks.prisma.protocolComment.findUnique.mockResolvedValueOnce({
      ...fullRow,
      protocolBatchId: "batch_1",
      solanaRecordPubkey: null,
      protocolBatch: {
        arweaveTxId: "ar2",
        leafCount: 32,
        treeIdHash: "treehash",
        commitTxSignature: "tx1",
        manifestCid: "bafymanifest",
      },
    });
    const proofRes = await getCommentProofRoute(
      new NextRequest("https://www.commentprotocol.com/api/v1/comment/c_high/proof", {
        headers: { Authorization: "Bearer user-jwt-ignored-on-public-route" },
      }),
      { params: Promise.resolve({ commentId: "c_high" }) },
    );
    expect(proofRes.status).toBe(200);
    const proofJson = (await proofRes.json()) as { treeSize: number | null };
    expect(proofJson.treeSize).toBe(32);
    // M-30: public cacheable even with Authorization header!
    expect(proofRes.headers.get("Cache-Control")).toContain("public,");
    expect(proofRes.headers.get("Vary")).toBeNull();
  });

  it("M-30: All 5 public read routes use branchesOnAuth: false and stay publicly edge-cacheable even when Authorization is sent", async () => {
    const authHeaders = {
      Origin: "https://topnews.network",
      Authorization: "Bearer some-user-token",
    };

    // 1. comments/recent
    mocks.prisma.protocolComment.findMany.mockResolvedValueOnce([]);
    const recentRes = await getRecentCommentsRoute(
      new NextRequest("https://www.commentprotocol.com/api/v1/apps/topnews/comments/recent", {
        headers: authHeaders,
      }),
      { params: Promise.resolve({ appId: "topnews" }) },
    );
    expect(recentRes.status).toBe(200);
    expect(recentRes.headers.get("Cache-Control")).toContain("public,");
    expect(recentRes.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(recentRes.headers.get("Vary")).toBeNull();

    // 2. comment/[commentId]
    mocks.prisma.protocolComment.findUnique.mockResolvedValueOnce({
      id: "c_1",
      appId: "topnews",
      targetHash: "a".repeat(64),
      targetType: "url",
      targetId: "https://topnews.network/crypto/item/1",
      authorWallet: Keypair.generate().publicKey.toBase58(),
      userId: null,
      parentId: null,
      body: "hi",
      bodyFormat: "plain",
      cid: "cpv1_" + "a".repeat(64),
      cidHash: "b".repeat(64),
      signature: "sig",
      nonce: "n",
      client: "topnews",
      score: 1,
      upvotes: 1,
      downvotes: 0,
      commitmentStatus: "pending",
      categoryTag: "Crypto",
      createdAt: new Date(),
      hidden: false,
      authorDeletedAt: null,
      onChainBatchId: null,
      commitTxSignature: null,
      leafIndex: null,
      leafHash: null,
      merkleRoot: null,
      merkleProof: null,
      arweaveTxId: null,
      source: "api",
      forceIncludeTxSig: null,
      signedCreatedAt: null,
      commentKind: "human",
      agentDid: null,
      user: null,
      protocolBatch: null,
    });
    mocks.prisma.protocolComment.findMany.mockResolvedValueOnce([]);
    const commentRes = await getCommentRoute(
      new NextRequest("https://www.commentprotocol.com/api/v1/comment/c_1", {
        headers: authHeaders,
      }),
      { params: Promise.resolve({ commentId: "c_1" }) },
    );
    expect(commentRes.status).toBe(200);
    expect(commentRes.headers.get("Cache-Control")).toContain("public,");
    expect(commentRes.headers.get("Vary")).toBeNull();

    // 3. users/[username]/badges
    mocks.prisma.user.findFirst.mockResolvedValueOnce({ id: "u_b", username: "bob" });
    mocks.computeUserBadges.mockResolvedValueOnce({
      badges: [],
      totalComments: 1,
      streakDays: 0,
      humanityVerified: false,
      humanityVerifiedAt: null,
      humanityConfigured: true,
      gitcoinVerified: false,
      gitcoinScore: null,
      gitcoinVerifiedAt: null,
      gitcoinConfigured: true,
      og69Verified: false,
      reputationUsdc: 0,
      twitterConnected: false,
      twitterUsername: null,
    });
    const badgesRes = await getUserBadgesRoute(
      new NextRequest("https://www.commentprotocol.com/api/v1/users/bob/badges", {
        headers: authHeaders,
      }),
      { params: Promise.resolve({ username: "bob" }) },
    );
    expect(badgesRes.status).toBe(200);
    expect(badgesRes.headers.get("Cache-Control")).toContain("public,");
    expect(badgesRes.headers.get("Vary")).toBeNull();

    // 4. users/[username]/comments
    mocks.prisma.user.findUnique.mockResolvedValueOnce({
      id: "u_b",
      username: "bob",
      about: null,
      karma: 1,
      reputationMicroUsdc: BigInt(0),
      walletAddress: null,
      ethWalletAddress: null,
      createdAt: new Date(),
    });
    mocks.computeUserBadges.mockResolvedValueOnce({
      badges: [],
      totalComments: 0,
      streakDays: 0,
      humanityVerified: false,
      humanityVerifiedAt: null,
      humanityConfigured: true,
      gitcoinVerified: false,
      gitcoinScore: null,
      gitcoinVerifiedAt: null,
      gitcoinConfigured: true,
      og69Verified: false,
      reputationUsdc: 0,
      twitterConnected: false,
      twitterUsername: null,
    });
    const userCommentsRes = await getUserCommentsRoute(
      new NextRequest("https://www.commentprotocol.com/api/users/bob/comments", {
        headers: authHeaders,
      }),
      { params: Promise.resolve({ username: "bob" }) },
    );
    expect(userCommentsRes.status).toBe(200);
    expect(userCommentsRes.headers.get("Cache-Control")).toContain("public,");
    expect(userCommentsRes.headers.get("Vary")).toBeNull();
  });

  it("M-31: humanity/worldid/confirm awaits invalidateUserBadgeCacheAsync", async () => {
    process.env.WORLD_ID_APP_ID = "app_staging_test";
    process.env.WORLD_ID_ACTION = "verify_human";
    const wallet = Keypair.generate().publicKey.toBase58();
    mocks.getAuthedPrivyUser.mockResolvedValueOnce({
      id: "u_wid_confirm",
      walletAddress: wallet,
      humanityTier: 1,
    });
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce({
      ok: true,
      json: async () => ({ success: true }),
    } as Response);
    mocks.prisma.user.findFirst.mockResolvedValueOnce(null);
    mocks.prisma.user.updateMany.mockResolvedValueOnce({ count: 1 });

    let invalidatedResolved = false;
    mocks.invalidateUserBadgeCacheAsync.mockImplementationOnce(async () => {
      await new Promise((r) => setTimeout(r, 10));
      invalidatedResolved = true;
    });

    const res = await postWorldIdConfirm(
      new NextRequest("https://www.commentprotocol.com/api/v1/humanity/worldid/confirm", {
        method: "POST",
        headers: {
          Origin: "https://www.commentprotocol.com",
          Authorization: "Bearer tok",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          wallet,
          proof: "0xproof",
          merkleRoot: "0xroot",
          nullifierHash: "0xnullifier123456",
          verificationLevel: "orb",
        }),
      }),
    );
    expect(res.status).toBe(200);
    expect(invalidatedResolved).toBe(true);
    expect(mocks.invalidateUserBadgeCacheAsync).toHaveBeenCalledWith("u_wid_confirm");
  });

  it("L-12: GET /api/me surfaces provider: 'worldid' and worldIdVerified: true for World ID-only users", async () => {
    mocks.getAuthedDbUser.mockResolvedValueOnce({
      id: "u_me_wid",
      username: "worlduser",
      about: "",
      email: null,
      emailVerifiedAt: null,
      emailNotifications: true,
      ftdpConsentGranted: true,
      karma: 10,
      createdAt: new Date("2026-01-01T00:00:00Z"),
      walletAddress: Keypair.generate().publicKey.toBase58(),
      ethWalletAddress: null,
      preferredPayoutChain: "solana",
      reputationMicroUsdc: BigInt(0),
      humanityExpiresAt: null,
      gitcoinExpiresAt: null,
      worldIdNullifier: "0xworldid-nullifier-xyz",
    });
    mocks.computeUserBadges.mockResolvedValueOnce({
      badges: [],
      totalComments: 150,
      streakDays: 5,
      humanityVerified: false,
      humanityVerifiedAt: null,
      humanityConfigured: true,
      gitcoinVerified: false,
      gitcoinScore: null,
      gitcoinVerifiedAt: null,
      gitcoinConfigured: true,
      og69Verified: false,
      reputationUsdc: 0,
      twitterConnected: false,
      twitterUsername: null,
    });

    const res = await getMeRoute(
      new NextRequest("https://www.commentprotocol.com/api/me", {
        headers: { Authorization: "Bearer tok" },
      }),
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      worldIdVerified: boolean;
      humanVerification: {
        verified: boolean;
        provider: string | null;
        worldIdVerified: boolean;
      };
    };
    expect(json.worldIdVerified).toBe(true);
    expect(json.humanVerification.verified).toBe(true);
    expect(json.humanVerification.provider).toBe("worldid");
    expect(json.humanVerification.worldIdVerified).toBe(true);
  });

  it("L-13: CI workflow removes continue-on-error: true on npm audit and enforces a scoped GHSA allowlist", () => {
    const ciYml = fs.readFileSync(path.join(REPO_ROOT, ".github/workflows/ci.yml"), "utf8");
    expect(ciYml).not.toContain("continue-on-error: true");
    expect(ciYml).toContain("GHSA-mrhx-c7xc-m3w5");
    expect(ciYml).toContain("Unallowlisted high/critical production vulnerabilities");
  });
});
