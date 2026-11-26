import {
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import {
  createAssociatedTokenAccountInstruction,
  createTransferInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { prisma } from "@/lib/prisma";
import { getSolanaRpcUrl } from "@/lib/solana-json-rpc";
import {
  DOMAIN_MINT_OG_SPLITTER_LAMPORTS,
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
  getUtcEpochDate,
  isValidEthAddress,
  isValidSolanaAddress,
  microUsdcToCents,
  normalizeTopicKey,
  SOLANA_USDC_MINT,
  type PayoutChain,
  type PrizePoolTopicType,
} from "./config";
import { computeTopNPoolSplit, getTopCommentersForPool } from "./ranking";
import {
  initializeSolanaMultiSplitterPool,
  syncSolanaMultiSplitterDaily,
} from "./multisplitter-sync";

export async function ensurePrizePool(
  topicType: PrizePoolTopicType,
  rawTopicKey: string,
  label?: string
) {
  const topicKey = normalizeTopicKey(topicType, rawTopicKey);
  const derivedSol = deriveSolanaPoolAddresses(topicType, topicKey);
  const ethTreasury = getEthPrizeTreasuryAddress();

  const existing = await prisma.prizePool.findUnique({
    where: { topicType_topicKey: { topicType, topicKey } },
  });
  if (existing) {
    // Keep display label updated if previously empty
    if (!existing.label && label) {
      return prisma.prizePool.update({
        where: { id: existing.id },
        data: { label },
      });
    }
    return existing;
  }

  return prisma.prizePool.create({
    data: {
      topicType,
      topicKey,
      label: label?.trim() || topicKey,
      dailyDistributionBps: DEFAULT_DAILY_DISTRIBUTION_BPS,
      topN: DEFAULT_TOP_N,
      solanaSplitterPda: derivedSol.splitterPda,
      solanaReserveAddress: derivedSol.reserveAuthorityPda,
      ethVaultAddress: ethTreasury,
    },
  });
}

/**
 * Provisions a PrizePool record AND deploys/initializes its on-chain Multi-Splitter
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

export const HALL_OF_FAME_OG_POOL_KEY = "hall-of-fame-og-collection";
export const HALL_OF_FAME_OG_POOL_LABEL = "Hall of Fame & The OG Collection";

/**
 * Credits the 50% / 30% / 20% split of a verified .42069 SOL domain mint:
 *  - 50% (0.210345 SOL) immediately pre-funds the newly minted domain's PrizePool
 *  - 30% (0.126207 SOL) streams into the global Hall of Fame & OG Collection PrizePool
 *  - 20% (0.084138 SOL) retained as protocol treasury revenue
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
  const ogHofMicroUsdc = lamportsToMicroUsdc(
    DOMAIN_MINT_OG_SPLITTER_LAMPORTS,
    solUsdPrice
  );

  // 1. Seed 50% into the new domain's own PrizePool (idempotent via unique txHash suffix)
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

  // 2. Route 30% into the global Hall of Fame & OG Collection PrizePool
  const ogHofTxKey = `${params.txSignature}:og-hof-split`;
  const existingOgSeed = await prisma.prizePoolDonation.findUnique({
    where: { txHash: ogHofTxKey },
    select: { id: true },
  });
  if (!existingOgSeed && ogHofMicroUsdc > BigInt(0)) {
    await recordVerifiedDonation({
      topicType: "topic",
      topicKey: HALL_OF_FAME_OG_POOL_KEY,
      label: HALL_OF_FAME_OG_POOL_LABEL,
      chain: "solana",
      txHash: ogHofTxKey,
      donorAddress: params.donorAddress,
      amountMicroUsdc: ogHofMicroUsdc,
      userId: params.userId ?? null,
    });
  }

  return {
    solUsdPrice,
    domainSeedLamports: DOMAIN_MINT_POOL_SEED_LAMPORTS,
    domainSeedMicroUsdc: domainSeedMicroUsdc.toString(),
    ogHofLamports: DOMAIN_MINT_OG_SPLITTER_LAMPORTS,
    ogHofMicroUsdc: ogHofMicroUsdc.toString(),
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
  const domain = await prisma.domain.findUnique({
    where: { hostname: topicKey.toLowerCase() },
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
  const pool = await ensurePrizePool(params.topicType, params.topicKey, params.label);

  const result = await prisma.$transaction(async (tx) => {
    const donation = await tx.prizePoolDonation.create({
      data: {
        poolId: pool.id,
        userId: params.userId ?? null,
        chain: params.chain,
        donorAddress: params.donorAddress,
        amountMicroUsdc: params.amountMicroUsdc,
        txHash: params.txHash,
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
  status: "distributed" | "skipped_already_done" | "skipped_empty" | "skipped_no_commenters";
  distributedMicroUsdc: string;
  recipientCount: number;
};

/**
 * Runs the 1%/day (dailyDistributionBps / 10_000) distribution for a single prize pool.
 * Idempotent per (poolId, epochDate) UTC day.
 */
export async function distributePoolForEpoch(
  poolId: string,
  epochDate = getUtcEpochDate()
): Promise<PoolDistributionResult> {
  const pool = await prisma.prizePool.findUnique({ where: { id: poolId } });
  if (!pool) {
    throw new Error(`PrizePool ${poolId} not found`);
  }

  const already = await prisma.prizePoolDistribution.findUnique({
    where: { poolId_epochDate: { poolId: pool.id, epochDate } },
  });
  if (already) {
    return {
      poolId: pool.id,
      topicType: pool.topicType,
      topicKey: pool.topicKey,
      epochDate,
      status: "skipped_already_done",
      distributedMicroUsdc: already.distributedMicroUsdc.toString(),
      recipientCount: already.recipientCount,
    };
  }

  const totalBalance = pool.solanaBalanceMicroUsdc + pool.ethBalanceMicroUsdc;
  const fullDailyBudget =
    (totalBalance * BigInt(pool.dailyDistributionBps)) / BigInt(10000);

  if (totalBalance <= BigInt(0) || fullDailyBudget <= BigInt(0)) {
    return {
      poolId: pool.id,
      topicType: pool.topicType,
      topicKey: pool.topicKey,
      epochDate,
      status: "skipped_empty",
      distributedMicroUsdc: "0",
      recipientCount: 0,
    };
  }

  const ranked = await getTopCommentersForPool(
    pool.topicType as PrizePoolTopicType,
    pool.topicKey,
    pool.topN
  );
  // Each Top-30 commenter receives 1/30th of 1% daily; if < 30 commenters, unused slots stay in reserve
  const allocations = computeTopNPoolSplit(ranked, fullDailyBudget, pool.topN);
  const actualDailyDistribution = allocations.reduce(
    (sum, a) => sum + a.amountMicroUsdc,
    BigInt(0)
  );
  if (allocations.length === 0 || actualDailyDistribution <= BigInt(0)) {
    return {
      poolId: pool.id,
      topicType: pool.topicType,
      topicKey: pool.topicKey,
      epochDate,
      status: "skipped_no_commenters",
      distributedMicroUsdc: "0",
      recipientCount: 0,
    };
  }

  // Deduct ONLY what is actually distributed (proportional across Solana & Ethereum reserves)
  let solDrip =
    totalBalance > BigInt(0)
      ? (actualDailyDistribution * pool.solanaBalanceMicroUsdc) / totalBalance
      : BigInt(0);
  if (solDrip > pool.solanaBalanceMicroUsdc) solDrip = pool.solanaBalanceMicroUsdc;
  let ethDrip = actualDailyDistribution - solDrip;
  if (ethDrip > pool.ethBalanceMicroUsdc) {
    ethDrip = pool.ethBalanceMicroUsdc;
    solDrip = actualDailyDistribution - ethDrip;
  }

  // If the on-chain Solana Multi-Splitter program + operator key are configured,
  // sync Top-30 equal share weights (1 share each = 1/30th of 1% per commenter) and trigger drip_daily.
  let solanaOnChainTxSig: string | null = null;
  let solanaSplitterPda: string | null = pool.solanaSplitterPda;
  try {
    const syncRes = await syncSolanaMultiSplitterDaily({
      topicType: pool.topicType,
      topicKey: pool.topicKey,
      dailyBps: pool.dailyDistributionBps,
      topShareholders: allocations
        .filter((a) => Boolean(a.walletAddress))
        .map((a) => ({
          walletAddress: a.walletAddress as string,
          shares: 1,
        })),
      operator: loadSolanaOperatorKeypair(),
    });
    if (syncRes) {
      solanaOnChainTxSig = syncRes.txSig;
      solanaSplitterPda = syncRes.splitterPda;
    }
  } catch (err) {
    console.error("[prize-pools] on-chain Solana splitter sync error:", err);
  }

  const updatedPool = await prisma.$transaction(async (tx) => {
    const dist = await tx.prizePoolDistribution.create({
      data: {
        poolId: pool.id,
        epochDate,
        poolBalanceMicroUsdc: totalBalance,
        distributedMicroUsdc: actualDailyDistribution,
        solanaDripMicroUsdc: solDrip,
        ethDripMicroUsdc: ethDrip,
        recipientCount: allocations.length,
        solanaTxSig: solanaOnChainTxSig,
        status: "completed",
      },
    });

    await tx.prizePoolEarning.createMany({
      data: allocations.map((a) => ({
        distributionId: dist.id,
        poolId: pool.id,
        userId: a.userId,
        rank: a.rank,
        scoreWeight: a.score,
        amountMicroUsdc: a.amountMicroUsdc,
        payoutChain: a.preferredPayoutChain,
        payoutAddress:
          a.preferredPayoutChain === "ethereum"
            ? a.ethWalletAddress
            : a.walletAddress,
        status: "accrued",
      })),
    });

    return tx.prizePool.update({
      where: { id: pool.id },
      data: {
        solanaSplitterPda,
        solanaBalanceMicroUsdc: { decrement: solDrip },
        ethBalanceMicroUsdc: { decrement: ethDrip },
        totalDistributedMicroUsdc: { increment: actualDailyDistribution },
        lastDistributedAt: new Date(),
      },
    });
  });

  const remaining =
    updatedPool.solanaBalanceMicroUsdc + updatedPool.ethBalanceMicroUsdc;
  await syncDomainRewardPoolCents(pool.topicType, pool.topicKey, remaining);

  return {
    poolId: pool.id,
    topicType: pool.topicType,
    topicKey: pool.topicKey,
    epochDate,
    status: "distributed",
    distributedMicroUsdc: actualDailyDistribution.toString(),
    recipientCount: allocations.length,
  };
}

export async function distributeAllEligiblePools(epochDate = getUtcEpochDate()) {
  const pools = await prisma.prizePool.findMany({
    where: {
      OR: [
        { solanaBalanceMicroUsdc: { gt: BigInt(0) } },
        { ethBalanceMicroUsdc: { gt: BigInt(0) } },
      ],
    },
    select: { id: true },
  });

  const results: PoolDistributionResult[] = [];
  for (const p of pools) {
    try {
      results.push(await distributePoolForEpoch(p.id, epochDate));
    } catch (err) {
      results.push({
        poolId: p.id,
        topicType: "unknown",
        topicKey: "unknown",
        epochDate,
        status: "skipped_empty",
        distributedMicroUsdc: "0",
        recipientCount: 0,
      });
      console.error("[prize-pools] distribute error for pool", p.id, err);
    }
  }
  return results;
}

function loadSolanaOperatorKeypair(): Keypair | null {
  const raw =
    process.env.PRIZE_POOL_SOLANA_OPERATOR_KEYPAIR?.trim() ||
    process.env.COMMITTER_KEYPAIR?.trim();
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as number[];
    if (!Array.isArray(parsed) || parsed.length < 32) return null;
    return Keypair.fromSecretKey(Uint8Array.from(parsed));
  } catch {
    return null;
  }
}

async function sendSolanaUsdcPayout(
  destinationOwner: string,
  amountMicroUsdc: bigint
): Promise<string> {
  const operator = loadSolanaOperatorKeypair();
  if (!operator) {
    throw new Error(
      "Solana USDC payout operator key is not configured yet (PRIZE_POOL_SOLANA_OPERATOR_KEYPAIR)."
    );
  }
  const connection = new Connection(getSolanaRpcUrl(), "confirmed");
  const mint = new PublicKey(SOLANA_USDC_MINT);
  const recipient = new PublicKey(destinationOwner);

  const fromAta = getAssociatedTokenAddressSync(mint, operator.publicKey);
  const toAta = getAssociatedTokenAddressSync(mint, recipient, true);

  const tx = new Transaction();
  const toAtaInfo = await connection.getAccountInfo(toAta);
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

  return sendAndConfirmTransaction(connection, tx, [operator], {
    commitment: "confirmed",
  });
}

/**
 * Claims all accrued USDC rewards for a user in their chosen chain ("solana" | "ethereum").
 * Uses atomic row-level status locking (`accrued` -> `claiming` -> `claimed`) to prevent double-claims.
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
    throw new Error("Invalid Solana destination wallet address.");
  }
  if (params.chain === "ethereum" && !isValidEthAddress(addr)) {
    throw new Error("Invalid Ethereum destination wallet address (must start with 0x).");
  }

  // Atomically lock accrued earnings so concurrent requests cannot double-spend
  const locked = await prisma.$transaction(async (tx) => {
    const rows = await tx.prizePoolEarning.findMany({
      where: {
        userId: params.userId,
        status: "accrued",
        ...(params.poolId ? { poolId: params.poolId } : {}),
      },
      select: { id: true, amountMicroUsdc: true },
    });
    if (rows.length === 0) return { ids: [] as string[], total: BigInt(0) };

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
      throw new Error("Claim already in progress — please refresh and try again.");
    }
    const total = rows.reduce((sum, r) => sum + r.amountMicroUsdc, BigInt(0));
    return { ids, total };
  });

  if (locked.ids.length === 0 || locked.total <= BigInt(0)) {
    throw new Error("No accrued USDC rewards available to claim yet.");
  }

  try {
    let txHash: string;
    if (params.chain === "solana") {
      txHash = await sendSolanaUsdcPayout(addr, locked.total);
    } else {
      throw new Error(
        "Ethereum USDC auto-relayer key (PRIZE_POOL_ETH_OPERATOR_PRIVATE_KEY) is not configured on the server yet. Your rewards remain safely accrued — you can switch payout rail to Solana USDC or claim on Ethereum once the ETH treasury relayer is funded."
      );
    }

    await prisma.prizePoolEarning.updateMany({
      where: { id: { in: locked.ids }, status: "claiming" },
      data: {
        status: "claimed",
        payoutChain: params.chain,
        payoutAddress: addr,
        claimTxHash: txHash,
        claimedAt: new Date(),
      },
    });

    return {
      claimedMicroUsdc: locked.total,
      earningCount: locked.ids.length,
      chain: params.chain,
      destinationAddress: addr,
      txHash,
    };
  } catch (err) {
    // Release lock cleanly on payout failure so user never loses accrued balance
    await prisma.prizePoolEarning.updateMany({
      where: { id: { in: locked.ids }, status: "claiming" },
      data: { status: "accrued" },
    });
    throw err;
  }
}
