import bs58 from "bs58";
import { Prisma } from "@prisma/client";
import {
  Connection,
  Keypair,
  PublicKey,
  Transaction,
} from "@solana/web3.js";
import {
  createAssociatedTokenAccountInstruction,
  createTransferInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { prisma } from "@/lib/prisma";
import { getSolanaRpcUrl } from "@/lib/solana-json-rpc";
import {
  DOMAIN_MINT_POOL_SEED_LAMPORTS,
  DOMAIN_MINT_TREASURY_LAMPORTS,
  fetchSolUsdPrice,
  lamportsToMicroUsdc,
} from "@/lib/domain-mint-payment";
import {
  DEFAULT_DAILY_DISTRIBUTION_BPS,
  DEFAULT_TOP_N,
  deriveSolanaPoolAddresses,
  getEthPrizeTreasuryAddress,
  getSolanaSplitterProgramId,
  getUtcEpochDate,
  isValidEthAddress,
  isValidSolanaAddress,
  microUsdcToCents,
  MIN_CLAIM_SOLANA_MICRO_USDC,
  MIN_POOL_DISTRIBUTION_MICRO_USDC,
  parseTopicKey,
  sanitizePoolLabel,
  SOLANA_USDC_MINT,
  type PayoutChain,
  type PrizePoolTopicType,
} from "./config";
import { computeTopNPoolSplit, getTopCommentersForPool } from "./ranking";
import {
  initializeSolanaMultiSplitterPool,
  syncSolanaMultiSplitterDaily,
} from "./multisplitter-sync";

export class ClaimUserError extends Error {
  statusCode: number;
  constructor(message: string, statusCode = 400) {
    super(message);
    this.name = "ClaimUserError";
    this.statusCode = statusCode;
  }
}

export async function ensurePrizePool(
  topicType: PrizePoolTopicType,
  rawTopicKey: string,
  label?: string
) {
  const topicKey = parseTopicKey(topicType, rawTopicKey);
  if (!topicKey) {
    throw new Error("Invalid prize pool topicKey.");
  }
  const cleanLabel = sanitizePoolLabel(label, topicKey);
  const derivedSol = deriveSolanaPoolAddresses(topicType, topicKey);
  const ethTreasury = getEthPrizeTreasuryAddress();

  const existing = await prisma.prizePool.findUnique({
    where: { topicType_topicKey: { topicType, topicKey } },
  });
  if (existing) {
    if (!existing.label && label) {
      return prisma.prizePool.update({
        where: { id: existing.id },
        data: { label: cleanLabel },
      });
    }
    return existing;
  }

  try {
    return await prisma.prizePool.create({
      data: {
        topicType,
        topicKey,
        label: cleanLabel,
        dailyDistributionBps: DEFAULT_DAILY_DISTRIBUTION_BPS,
        topN: DEFAULT_TOP_N,
        solanaSplitterPda: derivedSol.splitterPda,
        solanaReserveAddress: derivedSol.reserveAuthorityPda,
        ethVaultAddress: ethTreasury,
      },
    });
  } catch (err) {
    if (
      err instanceof Prisma.PrismaClientKnownRequestError &&
      err.code === "P2002"
    ) {
      const raced = await prisma.prizePool.findUnique({
        where: { topicType_topicKey: { topicType, topicKey } },
      });
      if (raced) return raced;
    }
    throw err;
  }
}

/**
 * Provision a PrizePool record AND deploy/initialize its on-chain Multi-Splitter
 * instance (Solana PDA + USDC vaults when configured) for a newly minted domain or topic.
 */
export async function provisionPrizePoolWithSplitter(
  topicType: PrizePoolTopicType,
  rawTopicKey: string,
  label?: string
) {
  const pool = await ensurePrizePool(topicType, rawTopicKey, label);
  let onChainInitTxSig: string | null = null;

  try {
    const deployed = await initializeSolanaMultiSplitterPool({
      topicType: pool.topicType,
      topicKey: pool.topicKey,
      dailyBps: pool.dailyDistributionBps,
      operator: loadSolanaOperatorKeypair(),
    });
    if (deployed) {
      onChainInitTxSig = deployed.txSig;
      const updated = await prisma.prizePool.update({
        where: { id: pool.id },
        data: {
          solanaSplitterPda: deployed.splitterPda,
          solanaReserveAddress: deployed.reserveAuthorityPda,
        },
      });
      return { pool: updated, onChainInitTxSig };
    }
  } catch (err) {
    console.error(
      `[prize-pools] on-chain splitter init failed for ${pool.topicType}:${pool.topicKey}:`,
      err
    );
  }

  return { pool, onChainInitTxSig };
}

/**
 * Credits the 50% / 50% split of a verified 4.20 SOL domain mint:
 *  - 50% (2.10 SOL) immediately pre-funds the newly minted domain's PrizePool
 *  - 50% (2.10 SOL) retained as protocol treasury revenue
 * Fails closed if live SOL/USD oracle quotes are unavailable.
 */
export async function seedPoolsFromDomainMint(params: {
  hostname: string;
  txSignature: string;
  donorAddress: string;
  userId?: string | null;
}) {
  const solUsdPrice = await fetchSolUsdPrice();
  const domainSeedMicroUsdc = lamportsToMicroUsdc(
    DOMAIN_MINT_POOL_SEED_LAMPORTS,
    solUsdPrice
  );

  const domainSeedTxKey = `${params.txSignature}:domain-seed`;
  const existingDomainSeed = await prisma.prizePoolDonation.findUnique({
    where: { txHash: domainSeedTxKey },
    select: { id: true },
  });
  if (!existingDomainSeed && domainSeedMicroUsdc > BigInt(0)) {
    await recordVerifiedDonation({
      topicType: "domain",
      topicKey: params.hostname,
      label: params.hostname,
      chain: "solana",
      txHash: domainSeedTxKey,
      donorAddress: params.donorAddress,
      amountMicroUsdc: domainSeedMicroUsdc,
      userId: params.userId ?? null,
    });
  }

  return {
    solUsdPrice,
    domainSeedLamports: DOMAIN_MINT_POOL_SEED_LAMPORTS,
    domainSeedMicroUsdc: domainSeedMicroUsdc.toString(),
    treasuryLamports: DOMAIN_MINT_TREASURY_LAMPORTS,
  };
}

/** Sync Domain.RewardPool.prizePoolCents so the existing homepage table reflects live USDC pool balances. */
export async function syncDomainRewardPoolCents(
  topicType: string,
  topicKey: string,
  totalBalanceMicroUsdc: bigint
) {
  if (topicType !== "domain") return;
  const canonicalHost = parseTopicKey("domain", topicKey);
  if (!canonicalHost) return;
  const domain = await prisma.domain.findUnique({
    where: { hostname: canonicalHost },
    select: { id: true },
  });
  if (!domain) return;
  const cents = microUsdcToCents(totalBalanceMicroUsdc);
  await prisma.rewardPool.upsert({
    where: { domainId: domain.id },
    create: {
      domainId: domain.id,
      dailyDistributionBps: DEFAULT_DAILY_DISTRIBUTION_BPS,
      prizePoolCents: cents,
    },
    update: {
      prizePoolCents: cents,
    },
  });
}

export async function recordVerifiedDonation(params: {
  topicType: PrizePoolTopicType;
  topicKey: string;
  label?: string;
  chain: PayoutChain;
  txHash: string;
  donorAddress: string;
  amountMicroUsdc: bigint;
  userId?: string | null;
}) {
  if (params.amountMicroUsdc <= BigInt(0)) {
    throw new Error("Donation amount must be positive.");
  }
  const canonicalTxHash =
    params.chain === "ethereum"
      ? params.txHash.trim().toLowerCase()
      : params.txHash.trim();

  const pool = await ensurePrizePool(params.topicType, params.topicKey, params.label);

  const result = await prisma.$transaction(async (tx) => {
    const donation = await tx.prizePoolDonation.create({
      data: {
        poolId: pool.id,
        userId: params.userId ?? null,
        chain: params.chain,
        donorAddress: params.donorAddress,
        amountMicroUsdc: params.amountMicroUsdc,
        txHash: canonicalTxHash,
        verifiedOnChain: true,
      },
    });

    const updatedPool = await tx.prizePool.update({
      where: { id: pool.id },
      data: {
        ...(params.chain === "solana"
          ? { solanaBalanceMicroUsdc: { increment: params.amountMicroUsdc } }
          : { ethBalanceMicroUsdc: { increment: params.amountMicroUsdc } }),
        totalDonatedMicroUsdc: { increment: params.amountMicroUsdc },
      },
    });

    return { donation, pool: updatedPool };
  });

  const combined =
    result.pool.solanaBalanceMicroUsdc + result.pool.ethBalanceMicroUsdc;
  await syncDomainRewardPoolCents(pool.topicType, pool.topicKey, combined);

  return result;
}

export type PoolDistributionResult = {
  poolId: string;
  topicType: string;
  topicKey: string;
  epochDate: string;
  status:
    | "distributed"
    | "skipped_already_done"
    | "skipped_empty"
    | "skipped_no_commenters"
    | "failed";
  distributedMicroUsdc: string;
  recipientCount: number;
};

/**
 * Runs the 1%/day (dailyDistributionBps / 10_000) distribution for a single prize pool.
 * - Reserves the (poolId, epochDate) distribution row with status="processing" BEFORE any on-chain calls
 *   so concurrent cron runs hit the unique constraint (P2002) and skip cleanly.
 * - Guards balance decrements with atomic `gte` predicates so balances can never go negative.
 * - Marks on-chain Solana Multi-Splitter settled rows as `status: "onchain_claimable"` (never `"accrued"`)
 *   so off-chain `claimUserRewards` can never double-pay them.
 * - Zeroes out dropped Top-30 Solana wallets on-chain before updating new Top-30 and dripping.
 * - Fails closed on on-chain sync errors (marks distribution `"failed"` and preserves balances).
 */
export async function distributePoolForEpoch(
  poolId: string,
  epochDate = getUtcEpochDate()
): Promise<PoolDistributionResult> {
  const initialPool = await prisma.prizePool.findUnique({ where: { id: poolId } });
  if (!initialPool) {
    throw new Error(`PrizePool ${poolId} not found`);
  }

  const already = await prisma.prizePoolDistribution.findUnique({
    where: { poolId_epochDate: { poolId: initialPool.id, epochDate } },
  });
  if (already) {
    return {
      poolId: initialPool.id,
      topicType: initialPool.topicType,
      topicKey: initialPool.topicKey,
      epochDate,
      status: "skipped_already_done",
      distributedMicroUsdc: already.distributedMicroUsdc.toString(),
      recipientCount: already.recipientCount,
    };
  }

  const initialTotalBalance =
    initialPool.solanaBalanceMicroUsdc + initialPool.ethBalanceMicroUsdc;
  const initialFullDailyBudget =
    (initialTotalBalance * BigInt(initialPool.dailyDistributionBps)) / BigInt(10000);

  if (
    initialTotalBalance < MIN_POOL_DISTRIBUTION_MICRO_USDC ||
    initialFullDailyBudget <= BigInt(0)
  ) {
    return {
      poolId: initialPool.id,
      topicType: initialPool.topicType,
      topicKey: initialPool.topicKey,
      epochDate,
      status: "skipped_empty",
      distributedMicroUsdc: "0",
      recipientCount: 0,
    };
  }

  const ranked = await getTopCommentersForPool(
    initialPool.topicType as PrizePoolTopicType,
    initialPool.topicKey,
    initialPool.topN
  );
  if (ranked.length === 0) {
    return {
      poolId: initialPool.id,
      topicType: initialPool.topicType,
      topicKey: initialPool.topicKey,
      epochDate,
      status: "skipped_no_commenters",
      distributedMicroUsdc: "0",
      recipientCount: 0,
    };
  }

  // Reserve the (poolId, epochDate) distribution lock upfront inside a transaction
  // using fresh pool balances BEFORE any external on-chain calls.
  let reservedDistId: string;
  let totalBalance: bigint;
  let allocations: ReturnType<typeof computeTopNPoolSplit>;
  let actualDailyDistribution: bigint;
  let solDrip: bigint;
  let ethDrip: bigint;
  let poolSnapshot: typeof initialPool;

  try {
    const reservation = await prisma.$transaction(async (tx) => {
      const freshPool = await tx.prizePool.findUnique({ where: { id: poolId } });
      if (!freshPool) {
        throw new Error(`PrizePool ${poolId} not found`);
      }

      const bal = freshPool.solanaBalanceMicroUsdc + freshPool.ethBalanceMicroUsdc;
      const budget =
        (bal * BigInt(freshPool.dailyDistributionBps)) / BigInt(10000);
      if (bal < MIN_POOL_DISTRIBUTION_MICRO_USDC || budget <= BigInt(0)) {
        return { kind: "empty" as const };
      }

      const split = computeTopNPoolSplit(ranked, budget, freshPool.topN);
      const actual = split.reduce((sum, a) => sum + a.amountMicroUsdc, BigInt(0));
      if (split.length === 0 || actual <= BigInt(0)) {
        return { kind: "no_commenters" as const };
      }

      let sDrip =
        bal > BigInt(0)
          ? (actual * freshPool.solanaBalanceMicroUsdc) / bal
          : BigInt(0);
      if (sDrip > freshPool.solanaBalanceMicroUsdc) {
        sDrip = freshPool.solanaBalanceMicroUsdc;
      }
      let eDrip = actual - sDrip;
      if (eDrip > freshPool.ethBalanceMicroUsdc) {
        eDrip = freshPool.ethBalanceMicroUsdc;
        sDrip = actual - eDrip;
      }
      if (
        sDrip < BigInt(0) ||
        eDrip < BigInt(0) ||
        sDrip > freshPool.solanaBalanceMicroUsdc ||
        eDrip > freshPool.ethBalanceMicroUsdc
      ) {
        return { kind: "empty" as const };
      }

      const dist = await tx.prizePoolDistribution.create({
        data: {
          poolId: freshPool.id,
          epochDate,
          poolBalanceMicroUsdc: bal,
          distributedMicroUsdc: actual,
          solanaDripMicroUsdc: sDrip,
          ethDripMicroUsdc: eDrip,
          recipientCount: split.length,
          status: "processing",
        },
      });

      return {
        kind: "reserved" as const,
        distId: dist.id,
        freshPool,
        bal,
        split,
        actual,
        sDrip,
        eDrip,
      };
    });

    if (reservation.kind === "empty") {
      return {
        poolId: initialPool.id,
        topicType: initialPool.topicType,
        topicKey: initialPool.topicKey,
        epochDate,
        status: "skipped_empty",
        distributedMicroUsdc: "0",
        recipientCount: 0,
      };
    }
    if (reservation.kind === "no_commenters") {
      return {
        poolId: initialPool.id,
        topicType: initialPool.topicType,
        topicKey: initialPool.topicKey,
        epochDate,
        status: "skipped_no_commenters",
        distributedMicroUsdc: "0",
        recipientCount: 0,
      };
    }

    reservedDistId = reservation.distId;
    poolSnapshot = reservation.freshPool;
    totalBalance = reservation.bal;
    allocations = reservation.split;
    actualDailyDistribution = reservation.actual;
    solDrip = reservation.sDrip;
    ethDrip = reservation.eDrip;
  } catch (err) {
    if (
      err instanceof Prisma.PrismaClientKnownRequestError &&
      err.code === "P2002"
    ) {
      return {
        poolId: initialPool.id,
        topicType: initialPool.topicType,
        topicKey: initialPool.topicKey,
        epochDate,
        status: "skipped_already_done",
        distributedMicroUsdc: "0",
        recipientCount: 0,
      };
    }
    throw err;
  }

  // Filter on-chain Solana Multi-Splitter recipients strictly to Solana payout rail with verified Solana wallet
  const solanaRailAllocations = allocations.filter(
    (a) =>
      a.preferredPayoutChain === "solana" &&
      Boolean(a.walletAddress) &&
      isValidSolanaAddress(a.walletAddress as string)
  );
  const solanaRailUserIds = new Set(solanaRailAllocations.map((a) => a.userId));

  let solanaOnChainTxSig: string | null = null;
  let solanaSplitterPda: string | null = poolSnapshot.solanaSplitterPda;

  const splitterProgramId = getSolanaSplitterProgramId();
  const operator = loadSolanaOperatorKeypair();
  const shouldSyncOnChainSplitter = Boolean(
    splitterProgramId &&
      operator &&
      solDrip > BigInt(0) &&
      solanaRailAllocations.length > 0
  );

  if (shouldSyncOnChainSplitter) {
    // Look up previously synced on-chain Solana shareholders so dropped wallets get zeroed first
    const prevOnChainDist = await prisma.prizePoolDistribution.findFirst({
      where: {
        poolId: poolSnapshot.id,
        status: "completed",
        solanaTxSig: { not: null },
        id: { not: reservedDistId },
      },
      orderBy: { createdAt: "desc" },
      select: {
        earnings: {
          where: {
            payoutChain: "solana",
            payoutAddress: { not: null },
            status: { in: ["onchain_claimable", "accrued", "claimed"] },
          },
          select: { payoutAddress: true },
        },
      },
    });

    const previousShareholders = (prevOnChainDist?.earnings ?? [])
      .map((e) => e.payoutAddress)
      .filter((addr): addr is string => Boolean(addr));

    try {
      const syncRes = await syncSolanaMultiSplitterDaily({
        topicType: poolSnapshot.topicType,
        topicKey: poolSnapshot.topicKey,
        dailyBps: poolSnapshot.dailyDistributionBps,
        topShareholders: solanaRailAllocations.map((a) => ({
          walletAddress: a.walletAddress as string,
          shares: 1,
        })),
        previousShareholders,
        operator,
      });
      if (syncRes) {
        solanaOnChainTxSig = syncRes.txSig;
        solanaSplitterPda = syncRes.splitterPda;
      }
    } catch (err) {
      // Do NOT swallow sync errors: mark distribution failed and preserve DB balances
      console.error(
        `[prize-pools] on-chain Solana splitter sync failed for ${poolSnapshot.topicType}:${poolSnapshot.topicKey} (${epochDate}):`,
        err
      );
      await prisma.prizePoolDistribution
        .update({
          where: { id: reservedDistId },
          data: { status: "failed" },
        })
        .catch(() => {});

      return {
        poolId: poolSnapshot.id,
        topicType: poolSnapshot.topicType,
        topicKey: poolSnapshot.topicKey,
        epochDate,
        status: "failed",
        distributedMicroUsdc: "0",
        recipientCount: 0,
      };
    }
  }

  // Finalize DB ledger atomically with non-negative balance guard
  try {
    const updatedPool = await prisma.$transaction(async (tx) => {
      const decResult = await tx.prizePool.updateMany({
        where: {
          id: poolSnapshot.id,
          solanaBalanceMicroUsdc: { gte: solDrip },
          ethBalanceMicroUsdc: { gte: ethDrip },
        },
        data: {
          solanaSplitterPda,
          solanaBalanceMicroUsdc: { decrement: solDrip },
          ethBalanceMicroUsdc: { decrement: ethDrip },
          totalDistributedMicroUsdc: { increment: actualDailyDistribution },
          lastDistributedAt: new Date(),
        },
      });
      if (decResult.count !== 1) {
        throw new Error(
          `Insufficient pool balance during atomic decrement for pool ${poolSnapshot.id}`
        );
      }

      const settledOnChain = Boolean(solanaOnChainTxSig && solanaSplitterPda);

      await tx.prizePoolEarning.createMany({
        data: allocations.map((a) => {
          const isOnChainSplitterSettled =
            settledOnChain && solanaRailUserIds.has(a.userId);
          return {
            distributionId: reservedDistId,
            poolId: poolSnapshot.id,
            userId: a.userId,
            rank: a.rank,
            scoreWeight: a.score,
            amountMicroUsdc: a.amountMicroUsdc,
            payoutChain: a.preferredPayoutChain,
            payoutAddress:
              a.preferredPayoutChain === "ethereum"
                ? a.ethWalletAddress
                : a.walletAddress,
            // Mutually exclusive settlement: on-chain splitter rows are NEVER off-chain "accrued"
            status: isOnChainSplitterSettled ? "onchain_claimable" : "accrued",
            claimTxHash: isOnChainSplitterSettled ? solanaOnChainTxSig : null,
          };
        }),
      });

      await tx.prizePoolDistribution.update({
        where: { id: reservedDistId },
        data: {
          poolBalanceMicroUsdc: totalBalance,
          solanaTxSig: solanaOnChainTxSig,
          status: "completed",
        },
      });

      const refreshed = await tx.prizePool.findUnique({
        where: { id: poolSnapshot.id },
      });
      if (!refreshed) {
        throw new Error(`PrizePool ${poolSnapshot.id} disappeared after update`);
      }
      return refreshed;
    });

    const remaining =
      updatedPool.solanaBalanceMicroUsdc + updatedPool.ethBalanceMicroUsdc;
    await syncDomainRewardPoolCents(
      poolSnapshot.topicType,
      poolSnapshot.topicKey,
      remaining
    );

    return {
      poolId: poolSnapshot.id,
      topicType: poolSnapshot.topicType,
      topicKey: poolSnapshot.topicKey,
      epochDate,
      status: "distributed",
      distributedMicroUsdc: actualDailyDistribution.toString(),
      recipientCount: allocations.length,
    };
  } catch (err) {
    console.error(
      `[prize-pools] DB finalization failed for distribution ${reservedDistId} (solanaTxSig=${solanaOnChainTxSig ?? "none"}):`,
      err
    );
    await prisma.prizePoolDistribution
      .update({
        where: { id: reservedDistId },
        data: {
          status: "failed",
          solanaTxSig: solanaOnChainTxSig,
        },
      })
      .catch(() => {});

    return {
      poolId: poolSnapshot.id,
      topicType: poolSnapshot.topicType,
      topicKey: poolSnapshot.topicKey,
      epochDate,
      status: "failed",
      distributedMicroUsdc: "0",
      recipientCount: 0,
    };
  }
}

export async function distributeAllEligiblePools(epochDate = getUtcEpochDate()) {
  const pools = await prisma.prizePool.findMany({
    where: {
      OR: [
        { solanaBalanceMicroUsdc: { gt: BigInt(0) } },
        { ethBalanceMicroUsdc: { gt: BigInt(0) } },
      ],
    },
    orderBy: [
      { solanaBalanceMicroUsdc: "desc" },
      { ethBalanceMicroUsdc: "desc" },
    ],
    take: 200,
    select: { id: true, topicType: true, topicKey: true },
  });

  const results: PoolDistributionResult[] = [];
  for (const p of pools) {
    try {
      results.push(await distributePoolForEpoch(p.id, epochDate));
    } catch (err) {
      results.push({
        poolId: p.id,
        topicType: p.topicType,
        topicKey: p.topicKey,
        epochDate,
        status: "failed",
        distributedMicroUsdc: "0",
        recipientCount: 0,
      });
      console.error("[prize-pools] distribute error for pool", p.id, err);
    }
  }
  return results;
}

/**
 * Loads the dedicated Solana prize pool operator keypair.
 * NEVER falls back to COMMITTER_KEYPAIR (strict privilege isolation).
 */
export function loadSolanaOperatorKeypair(): Keypair | null {
  const raw =
    process.env.PRIZE_POOL_SOLANA_OPERATOR_KEYPAIR?.trim() ||
    process.env.SOLANA_PRIZE_OPERATOR_KEYPAIR?.trim() ||
    process.env.SOLANA_PRIZE_TREASURY_KEYPAIR?.trim();
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as number[];
    if (!Array.isArray(parsed) || parsed.length < 32) return null;
    return Keypair.fromSecretKey(Uint8Array.from(parsed));
  } catch {
    return null;
  }
}

async function prepareSignedSolanaUsdcPayout(
  operator: Keypair,
  destinationOwner: string,
  amountMicroUsdc: bigint
): Promise<{
  connection: Connection;
  tx: Transaction;
  preBroadcastSignature: string;
  blockhash: string;
  lastValidBlockHeight: number;
}> {
  const connection = new Connection(getSolanaRpcUrl(), "confirmed");
  const mint = new PublicKey(SOLANA_USDC_MINT);
  const recipient = new PublicKey(destinationOwner);

  const fromAta = getAssociatedTokenAddressSync(mint, operator.publicKey);
  const toAta = getAssociatedTokenAddressSync(mint, recipient, true);

  const tx = new Transaction();
  const [toAtaInfo, latest] = await Promise.all([
    connection.getAccountInfo(toAta),
    connection.getLatestBlockhash("confirmed"),
  ]);

  if (!toAtaInfo) {
    tx.add(
      createAssociatedTokenAccountInstruction(
        operator.publicKey,
        toAta,
        recipient,
        mint
      )
    );
  }

  tx.add(
    createTransferInstruction(fromAta, toAta, operator.publicKey, amountMicroUsdc)
  );
  tx.recentBlockhash = latest.blockhash;
  tx.feePayer = operator.publicKey;
  tx.sign(operator);

  if (!tx.signature) {
    throw new Error("Failed to sign Solana payout transaction.");
  }
  const preBroadcastSignature = bs58.encode(tx.signature);

  return {
    connection,
    tx,
    preBroadcastSignature,
    blockhash: latest.blockhash,
    lastValidBlockHeight: latest.lastValidBlockHeight,
  };
}

/**
 * Claims all off-chain `"accrued"` USDC rewards for a user to their verified wallet.
 * - Strictly excludes `"onchain_claimable"` (on-chain Multi-Splitter) and in-flight `"claiming"`/`"broadcast"` rows.
 * - Separates pre-broadcast preparation/signing from RPC broadcast:
 *   - Persists deterministic `claimTxHash` BEFORE calling `sendRawTransaction`.
 *   - Only reverts `"claiming"` -> `"accrued"` if a failure occurs strictly BEFORE broadcasting to RPC.
 *   - Once broadcast is attempted, rows move to `"broadcast"` -> `"claimed"` and are NEVER auto-reverted to `"accrued"`,
 *     preventing double-spends on confirmation timeout or post-broadcast DB hiccups.
 */
export async function claimUserRewards(params: {
  userId: string;
  chain: PayoutChain;
  destinationAddress: string;
  poolId?: string;
}): Promise<{
  claimedMicroUsdc: bigint;
  earningCount: number;
  chain: PayoutChain;
  destinationAddress: string;
  txHash: string;
}> {
  const addr = params.destinationAddress.trim();
  if (params.chain === "solana" && !isValidSolanaAddress(addr)) {
    throw new ClaimUserError("Invalid Solana destination wallet address.", 400);
  }
  if (params.chain === "ethereum" && !isValidEthAddress(addr)) {
    throw new ClaimUserError(
      "Invalid Ethereum destination wallet address (must start with 0x).",
      400
    );
  }

  // Fail fast BEFORE locking any earning rows if the payout rail is not enabled on the server
  if (params.chain === "ethereum") {
    throw new ClaimUserError(
      "Ethereum USDC automated payouts are not active yet. Your rewards remain safely accrued — switch to Solana USDC or claim on Ethereum once the relayer is enabled.",
      503
    );
  }

  const operator = loadSolanaOperatorKeypair();
  if (!operator) {
    throw new ClaimUserError(
      "Solana USDC automated payouts are temporarily unavailable. Your rewards remain safely accrued.",
      503
    );
  }

  const normalizedPoolId =
    params.poolId && !params.poolId.startsWith("virtual:")
      ? params.poolId.trim()
      : undefined;

  if (params.poolId && params.poolId.startsWith("virtual:")) {
    throw new ClaimUserError(
      "No off-chain accrued USDC rewards available to claim for this pool yet.",
      400
    );
  }

  const minClaimMicro = MIN_CLAIM_SOLANA_MICRO_USDC;

  // Atomically lock ONLY off-chain "accrued" earnings (NEVER "onchain_claimable" / "claiming" / "broadcast")
  const locked = await prisma.$transaction(async (tx) => {
    const rows = await tx.prizePoolEarning.findMany({
      where: {
        userId: params.userId,
        status: "accrued",
        ...(normalizedPoolId ? { poolId: normalizedPoolId } : {}),
      },
      select: { id: true, amountMicroUsdc: true },
    });
    if (rows.length === 0) return { ids: [] as string[], total: BigInt(0) };

    const total = rows.reduce((sum, r) => sum + r.amountMicroUsdc, BigInt(0));
    if (total < minClaimMicro) {
      throw new ClaimUserError(
        "Minimum claim on Solana is $1.00 USDC. Your rewards keep stacking across all days and domains until ready to claim.",
        400
      );
    }

    const ids = rows.map((r) => r.id);
    const updated = await tx.prizePoolEarning.updateMany({
      where: { id: { in: ids }, status: "accrued" },
      data: {
        status: "claiming",
        payoutChain: params.chain,
        payoutAddress: addr,
      },
    });
    if (updated.count !== ids.length) {
      throw new ClaimUserError(
        "Claim already in progress — please refresh and try again.",
        409
      );
    }
    return { ids, total };
  });

  if (locked.ids.length === 0 || locked.total <= BigInt(0)) {
    // Check if the user has on-chain splitter claimable rewards to give a clear message
    const onChainCount = await prisma.prizePoolEarning.count({
      where: {
        userId: params.userId,
        status: "onchain_claimable",
        ...(normalizedPoolId ? { poolId: normalizedPoolId } : {}),
      },
    });
    if (onChainCount > 0) {
      throw new ClaimUserError(
        "Your rewards for this pool are settled directly on-chain in the Solana Multi-Splitter contract and can be withdrawn directly on-chain.",
        400
      );
    }
    throw new ClaimUserError(
      "No accrued USDC rewards available to claim yet.",
      400
    );
  }

  // Phase A: Pre-broadcast tx construction, signing, and durable signature persistence.
  // Any failure here occurred strictly BEFORE sending to RPC, so rolling back to "accrued" is safe.
  let prepared: Awaited<ReturnType<typeof prepareSignedSolanaUsdcPayout>>;
  try {
    prepared = await prepareSignedSolanaUsdcPayout(operator, addr, locked.total);
    await prisma.prizePoolEarning.updateMany({
      where: { id: { in: locked.ids }, status: "claiming" },
      data: {
        claimTxHash: prepared.preBroadcastSignature,
      },
    });
  } catch (err) {
    console.error("[prize-pools] claim pre-broadcast preparation failed:", err);
    await prisma.prizePoolEarning
      .updateMany({
        where: { id: { in: locked.ids }, status: "claiming" },
        data: { status: "accrued", claimTxHash: null },
      })
      .catch(() => {});
    throw new ClaimUserError(
      "Unable to prepare Solana payout transaction right now. Your rewards remain safely accrued.",
      503
    );
  }

  // Phase B: Broadcast signed transaction to RPC.
  // CRITICAL: Once sendRawTransaction is invoked, NEVER revert rows back to "accrued" in catch!
  const rawBytes = prepared.tx.serialize();
  let broadcastSig = prepared.preBroadcastSignature;

  try {
    broadcastSig = await prepared.connection.sendRawTransaction(rawBytes, {
      skipPreflight: false,
      preflightCommitment: "confirmed",
      maxRetries: 3,
    });

    // Record "broadcast" state immediately so even a confirmation timeout leaves a clear audit trail
    await prisma.prizePoolEarning
      .updateMany({
        where: { id: { in: locked.ids }, status: "claiming" },
        data: {
          status: "broadcast",
          claimTxHash: broadcastSig,
        },
      })
      .catch((dbErr) => {
        console.error(
          `[prize-pools] CRITICAL: failed to mark rows broadcast after RPC send (txHash=${broadcastSig}, userId=${params.userId}, ids=${locked.ids.join(",")}):`,
          dbErr
        );
      });

    const confirmation = await prepared.connection.confirmTransaction(
      {
        signature: broadcastSig,
        blockhash: prepared.blockhash,
        lastValidBlockHeight: prepared.lastValidBlockHeight,
      },
      "confirmed"
    );

    if (confirmation.value.err != null) {
      console.error(
        `[prize-pools] claim tx failed on-chain (txHash=${broadcastSig}, userId=${params.userId}, ids=${locked.ids.join(",")}):`,
        confirmation.value.err
      );
      throw new ClaimUserError(
        `Payout transaction ${broadcastSig} did not succeed on-chain and is held for reconciliation.`,
        502
      );
    }

    await prisma.prizePoolEarning
      .updateMany({
        where: {
          id: { in: locked.ids },
          status: { in: ["claiming", "broadcast"] },
        },
        data: {
          status: "claimed",
          payoutChain: params.chain,
          payoutAddress: addr,
          claimTxHash: broadcastSig,
          claimedAt: new Date(),
        },
      })
      .catch((dbErr) => {
        console.error(
          `[prize-pools] CRITICAL: payout confirmed on-chain but DB status update failed (txHash=${broadcastSig}, userId=${params.userId}, ids=${locked.ids.join(",")}):`,
          dbErr
        );
      });

    return {
      claimedMicroUsdc: locked.total,
      earningCount: locked.ids.length,
      chain: params.chain,
      destinationAddress: addr,
      txHash: broadcastSig,
    };
  } catch (err) {
    // NEVER revert to "accrued" once broadcast was attempted!
    console.error(
      `[prize-pools] claim broadcast/confirmation pending reconciliation (txHash=${broadcastSig}, userId=${params.userId}, ids=${locked.ids.join(",")}):`,
      err
    );
    if (err instanceof ClaimUserError) {
      throw err;
    }
    throw new ClaimUserError(
      `Payout transaction (${broadcastSig}) was submitted to Solana and is awaiting confirmation reconciliation. Please check your wallet before retrying.`,
      502
    );
  }
}
