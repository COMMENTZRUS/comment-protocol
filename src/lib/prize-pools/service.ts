import { Prisma } from "@prisma/client";
import bs58 from "bs58";
import {
  Keypair,
  PublicKey,
  SendTransactionError,
  Transaction,
} from "@solana/web3.js";
import {
  createAssociatedTokenAccountIdempotentInstruction,
  createTransferInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { prisma } from "@/lib/prisma";
import { filterPrizePoolEligibleUserIds } from "@/lib/poh/human-verification";
import { anchorDailyTallyReceipt } from "@/lib/protocol/committer";
import { resolveSnapshotEntryMerkleProof } from "@/lib/protocol/reputation-snapshot";
import {
  buildPoolTallyWitness,
  isRisc0ProverConfigured,
  proveDailyTallyViaRailway,
} from "@/lib/protocol/risc0-prover";
import { verifyPrivyUserOwnsSolanaWallet } from "@/lib/privy";
import { getEvmRpcUrl } from "@/lib/evm-chains";
import { jsonRpcPost } from "@/lib/solana-json-rpc";
import { createSolanaConnection, redactRpcError } from "@/lib/protocol/rpc";
import { prependPriorityFeeInstructions } from "@/lib/protocol/solana-priority-fee";
import {
  DOMAIN_MINT_TREASURY_BPS,
  MIN_DOMAIN_MINT_MICRO_USDC,
  splitDomainMintUsdc,
} from "@/lib/domain-mint-payment";
import {
  getPrivyEthServerWallet,
  getPrivySolanaServerWallet,
  isDeterministicPreBroadcastError,
  PreBroadcastError,
  sendEthUsdcFromPrivyServerWallet,
  sendSolanaUsdcFromPrivyServerWallet,
  UnconfirmedBroadcastError,
  verifyPrivyUserOwnsEthWallet,
} from "@/lib/privy-server-wallets";
import {
  DEFAULT_DAILY_DISTRIBUTION_BPS,
  DEFAULT_TOP_N,
  deriveSolanaPoolAddresses,
  ETH_PRIZE_CHAIN_ID,
  ETH_USDC_ADDRESS,
  getCompletedDailyWindow,
  getDailyWindowForEpochDate,
  getEthFeeAddress,
  getEthPrizeTreasuryAddress,
  getSolanaFeeAddress,
  getSolanaPrizeTreasuryAddress,
  getUtcEpochDate,
  isValidEthAddress,
  isValidSolanaAddress,
  microUsdcToCents,
  MIN_CLAIM_ETH_MICRO_USDC,
  MIN_CLAIM_SOLANA_MICRO_USDC,
  MIN_POOL_DISTRIBUTION_MICRO_USDC,
  normalizeTopicKey,
  SOLANA_USDC_MINT,
  type PayoutChain,
  type PrizePoolTopicType,
} from "./config";
import {
  verifyEthUsdcDeposit,
  verifySolanaUsdcDeposit,
  type VerifyDepositFailureCode,
} from "./verify-usdc";
import { computeTopNPoolSplit, getTopCommentersForPool } from "./ranking";
import {
  computeExpectedOnChainDrip,
  depositUsdcToSolanaMultiSplitterPool,
  fetchOnChainPrizePoolState,
  initializeSolanaMultiSplitterPool,
  isSolanaSplitterOperatorConfigured,
  SPLITTER_MIN_DRIP_INTERVAL_SECONDS,
  syncSolanaMultiSplitterDaily,
  syncSolanaMultiSplitterFromSnapshot,
  type SnapshotWinnerProofArg,
} from "./multisplitter-sync";

/** Cutoff timestamp when immutable `settledOnSolanaSplitter` stamping shipped (H-V4-19). */
const SPLITTER_SETTLED_MIGRATION_CUTOFF = new Date("2026-12-27T18:00:00Z");

/**
 * Prisma `where` filter matching `PrizePoolEarning` rows settled on-chain inside a Solana
 * Multi-Splitter PDA vault (M-11, H-V4-19). Uses the immutable `settledOnSolanaSplitter` flag
 * on all post-migration rows, with a strictly date-bounded legacy fallback for pre-migration
 * rows so unsynced post-migration earnings are never falsely locked behind `solanaTxSig`.
 */
export const SPLITTER_SETTLED_EARNING_WHERE: Prisma.PrizePoolEarningWhereInput = {
  OR: [
    { settledOnSolanaSplitter: true },
    {
      settledOnSolanaSplitter: false,
      createdAt: { lt: SPLITTER_SETTLED_MIGRATION_CUTOFF },
      payoutAddress: { not: null },
      NOT: { payoutAddress: { startsWith: "0x" } },
      distribution: {
        solanaTxSig: { not: null },
        solanaDripMicroUsdc: { gt: BigInt(0) },
      },
      pool: { solanaSplitterPda: { not: null } },
    },
  ],
};

export class DuplicateDepositTxError extends Error {
  constructor(message = "This transaction has already been credited.") {
    super(message);
    this.name = "DuplicateDepositTxError";
  }
}

function normalizeBaseDepositTxHash(txHash: string): string {
  const trimmed = txHash.trim();
  return trimmed.endsWith(":domain-seed")
    ? trimmed.slice(0, -":domain-seed".length)
    : trimmed;
}

/**
 * Acquires a PostgreSQL transaction-scoped advisory lock keyed by the normalized
 * deposit txHash to close cross-table TOCTOU replay races across endpoints.
 */
export async function lockDepositTxHash(
  tx: Prisma.TransactionClient,
  txHash: string
): Promise<void> {
  const baseTxHash = normalizeBaseDepositTxHash(txHash);
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${baseTxHash}))`;
}

/**
 * Checks ALL 4 deposit/mint tables so a transaction hash (including domain mint
 * `:domain-seed` entries) can never be replayed across endpoints.
 */
export async function isDepositTxAlreadyUsed(
  client: Pick<
    typeof prisma,
    "prizePoolDonation" | "userWalletLedger" | "protocolRevenueEvent" | "domain"
  >,
  txHash: string
): Promise<boolean> {
  const baseTxHash = normalizeBaseDepositTxHash(txHash);
  const seedTxHash = `${baseTxHash}:domain-seed`;

  const [existingDonation, existingLedger, existingRevenue, existingDomain] =
    await Promise.all([
      client.prizePoolDonation.findFirst({
        where: { txHash: { in: [baseTxHash, seedTxHash] } },
        select: { id: true },
      }),
      client.userWalletLedger.findUnique({
        where: { txHash: baseTxHash },
        select: { id: true },
      }),
      client.protocolRevenueEvent.findUnique({
        where: { txHash: baseTxHash },
        select: { id: true },
      }),
      client.domain.findUnique({
        where: { creationTxSignature: baseTxHash },
        select: { id: true },
      }),
    ]);

  return Boolean(
    existingDonation || existingLedger || existingRevenue || existingDomain
  );
}

/**
 * Verifies that an authenticated user owns the on-chain `donorAddress` that sent a
 * USDC deposit (either stored directly on `User` or linked on Privy).
 */
export async function verifyUserOwnsDepositWallet(
  user: {
    privyDid: string;
    walletAddress: string | null;
    ethWalletAddress: string | null;
  },
  chain: PayoutChain,
  donorAddress: string
): Promise<boolean> {
  const trimmed = donorAddress.trim();
  if (!trimmed) return false;
  if (chain === "solana") {
    if (user.walletAddress && user.walletAddress === trimmed) return true;
    return verifyPrivyUserOwnsSolanaWallet(user.privyDid, trimmed);
  }
  const lower = trimmed.toLowerCase();
  if (user.ethWalletAddress && user.ethWalletAddress.toLowerCase() === lower) {
    return true;
  }
  return verifyPrivyUserOwnsEthWallet(user.privyDid, lower);
}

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
    const patch: {
      label?: string;
      solanaSplitterPda?: string | null;
      solanaReserveAddress?: string | null;
      ethVaultAddress?: string | null;
    } = {};
    if (!existing.label && label) {
      patch.label = label;
    }
    // Sync deterministic Solana Multi-Splitter PDA & reserve addresses once the program is deployed,
    // or keep pooled Privy Server Wallet reserve pointers synced before deployment.
    if (!existing.solanaSplitterPda && derivedSol.splitterPda) {
      patch.solanaSplitterPda = derivedSol.splitterPda;
      patch.solanaReserveAddress = derivedSol.reserveAuthorityPda;
    } else if (
      !existing.solanaSplitterPda &&
      derivedSol.reserveAuthorityPda &&
      existing.solanaReserveAddress !== derivedSol.reserveAuthorityPda
    ) {
      patch.solanaReserveAddress = derivedSol.reserveAuthorityPda;
    }
    if (!existing.ethSplitterAddress && existing.ethVaultAddress !== ethTreasury) {
      patch.ethVaultAddress = ethTreasury;
    }
    if (Object.keys(patch).length > 0) {
      return prisma.prizePool.update({
        where: { id: existing.id },
        data: patch,
      });
    }
    return existing;
  }

  try {
    return await prisma.prizePool.create({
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
  } catch (err) {
    // L-4: Handle concurrent pool creation races cleanly without returning HTTP 500.
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      return prisma.prizePool.findUniqueOrThrow({
        where: { topicType_topicKey: { topicType, topicKey } },
      });
    }
    throw err;
  }
}

/**
 * Provisions a PrizePool record AND deploys/initializes its on-chain Multi-Splitter
 * instance (Solana PDA + USDC vaults when configured) for a newly minted domain or topic.
 */
export async function provisionPrizePoolWithSplitter(
  topicType: PrizePoolTopicType,
  rawTopicKey: string,
  label?: string,
  options?: { deferOnChainInit?: boolean }
) {
  const pool = await ensurePrizePool(topicType, rawTopicKey, label);
  let onChainInitTxSig: string | null = null;

  if (options?.deferOnChainInit) {
    return { pool, onChainInitTxSig };
  }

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
      redactRpcError(err)
    );
  }

  return { pool, onChainInitTxSig };
}

export type VerifiedDomainMintUsdc =
  | {
      ok: true;
      chain: PayoutChain;
      txHash: string;
      donorAddress: string;
      totalAmountMicroUsdc: bigint;
      poolSeedMicroUsdc: bigint;
      protocolFeeMicroUsdc: bigint;
      feeSettledOnChain: boolean;
    }
  | {
      ok: false;
      code: "not_confirmed" | "misconfigured" | "mismatch";
      error: string;
    };

/**
 * Verifies a custom USDC domain mint payment (>= $0.01 USDC) on Solana (SPL USDC) or Ethereum (ERC-20 USDC).
 * On Solana, when the Privy Server Wallet prize reserve and the 3.5% protocol revenue wallet are
 * distinct addresses, verifies the atomic 2-leg split (96.5% to Privy reserve + 3.5% to Revenue Server Wallet)
 * and also accepts a manual full USDC deposit sent directly to the Privy reserve.
 */
export async function verifyDomainMintUsdcPayment(params: {
  chain: PayoutChain;
  txHash: string;
}): Promise<VerifiedDomainMintUsdc> {
  const txHash =
    params.chain === "ethereum"
      ? params.txHash.trim().toLowerCase()
      : params.txHash.trim();

  if (!txHash) {
    return { ok: false, code: "mismatch", error: "Missing transaction hash." };
  }

  const mapVerifyFailure = (
    failure: { code?: VerifyDepositFailureCode; error: string }
  ): VerifiedDomainMintUsdc => {
    const safeError = redactRpcError(failure.error);
    const lower = safeError.toLowerCase();
    const isPending =
      failure.code === "not_confirmed" ||
      lower.includes("not finalized yet") ||
      lower.includes("not found yet") ||
      lower.includes("confirmation") ||
      lower.includes("rpc lookup failed");
    return {
      ok: false,
      code: isPending ? "not_confirmed" : "mismatch",
      error: safeError,
    };
  };

  if (params.chain === "solana") {
    const solReserve = getSolanaPrizeTreasuryAddress();
    const solFee = getSolanaFeeAddress();

    if (solReserve !== solFee) {
      const [reserveVerified, feeVerified] = await Promise.all([
        verifySolanaUsdcDeposit({
          txSignature: txHash,
          expectedRecipientOwner: solReserve,
          usdcMint: SOLANA_USDC_MINT,
        }),
        verifySolanaUsdcDeposit({
          txSignature: txHash,
          expectedRecipientOwner: solFee,
          usdcMint: SOLANA_USDC_MINT,
        }),
      ]);

      if (!reserveVerified.ok) {
        return mapVerifyFailure(reserveVerified);
      }

      // Atomic 2-leg split: 96.5% to Privy Server Wallet reserve + 3.5% to Revenue Privy Server Wallet
      if (feeVerified.ok && feeVerified.amountMicroUsdc > BigInt(0)) {
        const total = reserveVerified.amountMicroUsdc + feeVerified.amountMicroUsdc;
        if (total < MIN_DOMAIN_MINT_MICRO_USDC) {
          return {
            ok: false,
            code: "mismatch",
            error: "Domain prize pool deposit must be at least $0.01 USDC.",
          };
        }
        const expected = splitDomainMintUsdc(total);
        if (feeVerified.amountMicroUsdc + BigInt(1) < expected.protocolFeeMicroUsdc) {
          return {
            ok: false,
            code: "mismatch",
            error: "Solana protocol fee leg is below the 3.5% protocol fee.",
          };
        }
        return {
          ok: true,
          chain: "solana",
          txHash,
          donorAddress: reserveVerified.donorAddress,
          totalAmountMicroUsdc: total,
          poolSeedMicroUsdc: reserveVerified.amountMicroUsdc,
          protocolFeeMicroUsdc: feeVerified.amountMicroUsdc,
          feeSettledOnChain: true,
        };
      }

      // Manual single-leg deposit sent directly to the Privy prize reserve wallet
      if (reserveVerified.amountMicroUsdc < MIN_DOMAIN_MINT_MICRO_USDC) {
        return {
          ok: false,
          code: "mismatch",
          error: "Domain prize pool deposit must be at least $0.01 USDC.",
        };
      }
      const { poolSeedMicroUsdc, protocolFeeMicroUsdc } = splitDomainMintUsdc(
        reserveVerified.amountMicroUsdc
      );
      return {
        ok: true,
        chain: "solana",
        txHash,
        donorAddress: reserveVerified.donorAddress,
        totalAmountMicroUsdc: reserveVerified.amountMicroUsdc,
        poolSeedMicroUsdc,
        protocolFeeMicroUsdc,
        feeSettledOnChain: false,
      };
    }

    const verified = await verifySolanaUsdcDeposit({
      txSignature: txHash,
      expectedRecipientOwner: solReserve,
      usdcMint: SOLANA_USDC_MINT,
    });
    if (!verified.ok) return mapVerifyFailure(verified);

    if (verified.amountMicroUsdc < MIN_DOMAIN_MINT_MICRO_USDC) {
      return {
        ok: false,
        code: "mismatch",
        error: "Domain prize pool deposit must be at least $0.01 USDC.",
      };
    }

    const { poolSeedMicroUsdc, protocolFeeMicroUsdc } = splitDomainMintUsdc(
      verified.amountMicroUsdc
    );
    return {
      ok: true,
      chain: "solana",
      txHash,
      donorAddress: verified.donorAddress,
      totalAmountMicroUsdc: verified.amountMicroUsdc,
      poolSeedMicroUsdc,
      protocolFeeMicroUsdc,
      feeSettledOnChain: false,
    };
  }

  const ethTreasury = getEthPrizeTreasuryAddress();
  if (!ethTreasury) {
    return {
      ok: false,
      code: "misconfigured",
      error:
        "Ethereum USDC treasury address is not configured yet. Please use USDC (Solana) or configure the Ethereum treasury.",
    };
  }

  const verified = await verifyEthUsdcDeposit({
    txHash,
    expectedRecipientAddress: ethTreasury,
    usdcContract: ETH_USDC_ADDRESS,
    chainId: ETH_PRIZE_CHAIN_ID,
  });
  if (!verified.ok) return mapVerifyFailure(verified);

  if (verified.amountMicroUsdc < MIN_DOMAIN_MINT_MICRO_USDC) {
    return {
      ok: false,
      code: "mismatch",
      error: "Domain prize pool deposit must be at least $0.01 USDC.",
    };
  }

  const { poolSeedMicroUsdc, protocolFeeMicroUsdc } = splitDomainMintUsdc(
    verified.amountMicroUsdc
  );

  return {
    ok: true,
    chain: "ethereum",
    txHash,
    donorAddress: verified.donorAddress,
    totalAmountMicroUsdc: verified.amountMicroUsdc,
    poolSeedMicroUsdc,
    protocolFeeMicroUsdc,
    feeSettledOnChain: false,
  };
}

/**
 * Atomically records a verified domain mint's PrizePool, PrizePoolDonation (96.5% seed),
 * RewardPool balance sync, and ProtocolRevenueEvent (3.5% fee) INSIDE the caller's Prisma
 * transaction so `creationTxSignature` can never be consumed without crediting the pool (H-V4-22).
 */
export async function recordDomainMintSeedInTx(
  tx: Prisma.TransactionClient,
  params: {
    domainId: string;
    hostname: string;
    chain: PayoutChain;
    txHash: string;
    donorAddress: string;
    poolSeedMicroUsdc: bigint;
    protocolFeeMicroUsdc: bigint;
    feeSettledOnChain?: boolean;
    userId?: string | null;
  }
): Promise<{
  revenueWalletAddress: string;
  revenueEventId: string | null;
  seededNow: boolean;
}> {
  const topicKey = normalizeTopicKey("domain", params.hostname);
  const derivedSol = deriveSolanaPoolAddresses("domain", topicKey);
  const ethTreasury = getEthPrizeTreasuryAddress();

  const pool = await tx.prizePool.upsert({
    where: { topicType_topicKey: { topicType: "domain", topicKey } },
    create: {
      topicType: "domain",
      topicKey,
      label: topicKey,
      dailyDistributionBps: DEFAULT_DAILY_DISTRIBUTION_BPS,
      topN: DEFAULT_TOP_N,
      solanaSplitterPda: derivedSol.splitterPda,
      solanaReserveAddress: derivedSol.reserveAuthorityPda,
      ethVaultAddress: ethTreasury,
    },
    update: {},
  });

  const domainSeedTxKey = `${params.txHash}:domain-seed`;
  const existingDomainSeed = await tx.prizePoolDonation.findUnique({
    where: { txHash: domainSeedTxKey },
    select: { id: true },
  });

  let seededNow = false;
  let updatedPool = pool;
  if (!existingDomainSeed && params.poolSeedMicroUsdc > BigInt(0)) {
    await tx.prizePoolDonation.create({
      data: {
        poolId: pool.id,
        userId: params.userId ?? null,
        chain: params.chain,
        donorAddress: params.donorAddress,
        amountMicroUsdc: params.poolSeedMicroUsdc,
        txHash: domainSeedTxKey,
        verifiedOnChain: true,
      },
    });
    updatedPool = await tx.prizePool.update({
      where: { id: pool.id },
      data: {
        ...(params.chain === "solana"
          ? { solanaBalanceMicroUsdc: { increment: params.poolSeedMicroUsdc } }
          : { ethBalanceMicroUsdc: { increment: params.poolSeedMicroUsdc } }),
        totalDonatedMicroUsdc: { increment: params.poolSeedMicroUsdc },
      },
    });
    seededNow = true;
  }

  const combined =
    updatedPool.solanaBalanceMicroUsdc + updatedPool.ethBalanceMicroUsdc;
  await tx.rewardPool.upsert({
    where: { domainId: params.domainId },
    create: {
      domainId: params.domainId,
      dailyDistributionBps: DEFAULT_DAILY_DISTRIBUTION_BPS,
      prizePoolCents: microUsdcToCents(combined),
    },
    update: {
      prizePoolCents: microUsdcToCents(combined),
    },
  });

  const revenueWalletAddress =
    params.chain === "solana" ? getSolanaFeeAddress() : getEthFeeAddress();
  const settledOnChain = Boolean(params.feeSettledOnChain);
  const existingRev = await tx.protocolRevenueEvent.findUnique({
    where: { txHash: params.txHash },
    select: { id: true },
  });

  let revenueEventId = existingRev?.id ?? null;
  if (!existingRev && params.protocolFeeMicroUsdc > BigInt(0)) {
    const rev = await tx.protocolRevenueEvent.create({
      data: {
        source: "domain_mint",
        chain: params.chain,
        topicType: "domain",
        topicKey,
        txHash: params.txHash,
        payerAddress: params.donorAddress,
        userId: params.userId ?? null,
        revenueWalletAddress,
        grossAmountMicroUsdc:
          params.poolSeedMicroUsdc + params.protocolFeeMicroUsdc,
        feeBps: DOMAIN_MINT_TREASURY_BPS,
        feeAmountMicroUsdc: params.protocolFeeMicroUsdc,
        poolSeedMicroUsdc: params.poolSeedMicroUsdc,
        settledOnChain,
        settlementTxHash: settledOnChain ? params.txHash : null,
      },
      select: { id: true },
    });
    revenueEventId = rev.id;
  }

  return { revenueWalletAddress, revenueEventId, seededNow };
}

/**
 * Post-commit best-effort on-chain operations for a domain mint (sweeping single-leg
 * 3.5% fee to the Revenue Server Wallet and forwarding Solana 96.5% seed to the domain's
 * Multi-Splitter `reserve_vault` PDA). DB accounting is already committed atomically.
 */
export async function settleDomainMintOnChainPostCommit(params: {
  hostname: string;
  chain: PayoutChain;
  txHash: string;
  poolSeedMicroUsdc: bigint;
  protocolFeeMicroUsdc: bigint;
  feeSettledOnChain?: boolean;
  seededNow?: boolean;
}) {
  const topicKey = normalizeTopicKey("domain", params.hostname);
  const revenueWalletAddress =
    params.chain === "solana" ? getSolanaFeeAddress() : getEthFeeAddress();
  const reserveWalletAddress =
    params.chain === "solana"
      ? getSolanaPrizeTreasuryAddress()
      : getEthPrizeTreasuryAddress();

  let revenueSettledOnChain = Boolean(params.feeSettledOnChain);

  if (
    !revenueSettledOnChain &&
    params.protocolFeeMicroUsdc > BigInt(0) &&
    revenueWalletAddress.toLowerCase() !== reserveWalletAddress.toLowerCase()
  ) {
    try {
      let settlementTxHash: string | null = null;
      if (
        params.chain === "solana" &&
        params.protocolFeeMicroUsdc >= BigInt(100_000) &&
        getPrivySolanaServerWallet()
      ) {
        settlementTxHash = await sendSolanaUsdcFromPrivyServerWallet({
          destinationOwner: revenueWalletAddress,
          amountMicroUsdc: params.protocolFeeMicroUsdc,
        });
      } else if (
        params.chain === "ethereum" &&
        params.protocolFeeMicroUsdc >= BigInt(3_000_000) &&
        getPrivyEthServerWallet()
      ) {
        settlementTxHash = await sendEthUsdcFromPrivyServerWallet({
          destinationAddress: revenueWalletAddress,
          amountMicroUsdc: params.protocolFeeMicroUsdc,
          chainId: ETH_PRIZE_CHAIN_ID,
          idempotencyKey: `domain-fee:${params.txHash}`,
        });
      }
      if (settlementTxHash) {
        revenueSettledOnChain = true;
        await prisma.protocolRevenueEvent.updateMany({
          where: { txHash: params.txHash, settledOnChain: false },
          data: { settledOnChain: true, settlementTxHash },
        });
      }
    } catch (sweepErr) {
      console.error(
        `[prize-pools] revenue sweep deferred for ${topicKey} (${params.chain}):`,
        redactRpcError(sweepErr)
      );
    }
  }

  let vaultForwardTxSig: string | null = null;
  let vaultSplitterPda: string | null = null;
  let vaultReserveAta: string | null = null;

  if (
    params.seededNow !== false &&
    params.chain === "solana" &&
    params.poolSeedMicroUsdc >= BigInt(1_000_000)
  ) {
    try {
      const forwarded = await depositUsdcToSolanaMultiSplitterPool({
        topicType: "domain",
        topicKey,
        dailyBps: DEFAULT_DAILY_DISTRIBUTION_BPS,
        amountMicroUsdc: params.poolSeedMicroUsdc,
        operator: loadSolanaOperatorKeypair(),
      });
      if (forwarded) {
        vaultForwardTxSig = forwarded.txSig;
        vaultSplitterPda = forwarded.splitterPda;
        vaultReserveAta = forwarded.reserveVaultAta;
        await prisma.prizePool.updateMany({
          where: { topicType: "domain", topicKey },
          data: {
            solanaSplitterPda: forwarded.splitterPda,
            solanaReserveAddress: forwarded.reserveAuthorityPda,
          },
        });
      }
    } catch (forwardErr) {
      console.error(
        `[prize-pools] on-chain vault forward failed for ${topicKey}:`,
        redactRpcError(forwardErr)
      );
    }
  }

  return {
    chain: params.chain,
    poolSeedMicroUsdc: params.poolSeedMicroUsdc.toString(),
    protocolFeeMicroUsdc: params.protocolFeeMicroUsdc.toString(),
    revenueWalletAddress,
    revenueSettledOnChain,
    vaultForwardTxSig,
    vaultSplitterPda,
    vaultReserveAta,
  };
}

/**
 * Credits the 96.5% / 3.5% split of a verified USDC domain mint (Solana or Ethereum):
 *  - 96.5% immediately pre-funds the newly minted domain's PrizePool splitter
 *  - 3.5% is recorded as Protocol Revenue in `ProtocolRevenueEvent` and routed to the
 *    dedicated Revenue Privy Server Wallet (atomically on Solana; best-effort swept on Ethereum).
 */
export async function seedPoolsFromDomainMint(params: {
  hostname: string;
  chain: PayoutChain;
  txHash: string;
  donorAddress: string;
  poolSeedMicroUsdc: bigint;
  protocolFeeMicroUsdc: bigint;
  feeSettledOnChain?: boolean;
  userId?: string | null;
}) {
  const topicKey = normalizeTopicKey("domain", params.hostname);
  const domain = await prisma.domain.findUnique({
    where: { hostname: topicKey },
    select: { id: true },
  });
  let seededNow = false;
  if (domain) {
    const dbRes = await prisma.$transaction((tx) =>
      recordDomainMintSeedInTx(tx, {
        domainId: domain.id,
        hostname: topicKey,
        chain: params.chain,
        txHash: params.txHash,
        donorAddress: params.donorAddress,
        poolSeedMicroUsdc: params.poolSeedMicroUsdc,
        protocolFeeMicroUsdc: params.protocolFeeMicroUsdc,
        feeSettledOnChain: params.feeSettledOnChain,
        userId: params.userId ?? null,
      })
    );
    seededNow = dbRes.seededNow;
  } else {
    const domainSeedTxKey = `${params.txHash}:domain-seed`;
    const existingDomainSeed = await prisma.prizePoolDonation.findUnique({
      where: { txHash: domainSeedTxKey },
      select: { id: true },
    });
    if (!existingDomainSeed && params.poolSeedMicroUsdc > BigInt(0)) {
      await recordVerifiedDonation({
        topicType: "domain",
        topicKey,
        label: topicKey,
        chain: params.chain,
        txHash: domainSeedTxKey,
        donorAddress: params.donorAddress,
        amountMicroUsdc: params.poolSeedMicroUsdc,
        userId: params.userId ?? null,
        isDomainSeed: true,
      });
      seededNow = true;
    }
  }

  return settleDomainMintOnChainPostCommit({
    hostname: topicKey,
    chain: params.chain,
    txHash: params.txHash,
    poolSeedMicroUsdc: params.poolSeedMicroUsdc,
    protocolFeeMicroUsdc: params.protocolFeeMicroUsdc,
    feeSettledOnChain: params.feeSettledOnChain,
    seededNow,
  });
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
  isDomainSeed?: boolean;
  revenueEvent?: {
    source: string;
    revenueWalletAddress: string;
    feeBps: number;
    feeAmountMicroUsdc: bigint;
    settledOnChain: boolean;
    settlementTxHash: string | null;
  } | null;
}) {
  const pool = await ensurePrizePool(params.topicType, params.topicKey, params.label);

  const result = await prisma.$transaction(async (tx) => {
    if (!params.isDomainSeed) {
      await lockDepositTxHash(tx, params.txHash);
      if (await isDepositTxAlreadyUsed(tx, params.txHash)) {
        throw new DuplicateDepositTxError();
      }
    }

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

    if (params.revenueEvent && params.revenueEvent.feeAmountMicroUsdc > BigInt(0)) {
      await tx.protocolRevenueEvent.create({
        data: {
          source: params.revenueEvent.source,
          chain: params.chain,
          topicType: pool.topicType,
          topicKey: pool.topicKey,
          txHash: params.txHash,
          payerAddress: params.donorAddress,
          userId: params.userId ?? null,
          revenueWalletAddress: params.revenueEvent.revenueWalletAddress,
          grossAmountMicroUsdc:
            params.amountMicroUsdc + params.revenueEvent.feeAmountMicroUsdc,
          feeBps: params.revenueEvent.feeBps,
          feeAmountMicroUsdc: params.revenueEvent.feeAmountMicroUsdc,
          poolSeedMicroUsdc: params.amountMicroUsdc,
          settledOnChain: params.revenueEvent.settledOnChain,
          settlementTxHash: params.revenueEvent.settlementTxHash,
        },
      });
    }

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
    | "error";
  distributedMicroUsdc: string;
  recipientCount: number;
  error?: string;
};

type EpochPrefetchedData = {
  epochSnapshot?: {
    id: string;
    epochYyyymmdd: number;
    reputationRoot: string;
    manifestCidHash: string | null;
    leafCount: number;
  } | null;
  commentBatches?: Array<{
    appId: string;
    merkleRoot: string;
    manifestCid: string;
    commitTxSignature: string | null;
  }>;
  actionBatches?: Array<{
    appId: string;
    merkleRoot: string;
    bundleCid: string;
    commitTxSignature: string | null;
  }>;
};

export type DistributePoolOptions = {
  prefetched?: EpochPrefetchedData;
  /** Per-pool ZK prove timeout budget (defaults to 45s inside multi-pool cron, C-V4-11). */
  zkProveTimeoutMs?: number;
  zkMaxAttempts?: number;
  /** Absolute wall-clock deadline (ms since epoch) for H-12 budget enforcement. */
  deadlineMs?: number;
  /** Max time to wait when SPLITTER_SNAPSHOT_MODE=true sees a "persisting" snapshot (M-9). */
  snapshotWaitTimeoutMs?: number;
  snapshotPollIntervalMs?: number;
};

export const MIN_POOL_LOOP_REMAINING_MS = 25_000;
export const MIN_ZK_PROVE_WINDOW_MS = 5_000;
export const DEFAULT_SNAPSHOT_PERSISTING_WAIT_MS = 15_000;
const DEFAULT_SNAPSHOT_PERSISTING_POLL_MS = 1_000;

type EpochSnapshotHeader = {
  id: string;
  epochYyyymmdd: number;
  reputationRoot: string;
  manifestCidHash: string | null;
  leafCount: number;
  status: string;
};

async function waitForPersistingSnapshot(
  epochDate: string,
  initial: EpochSnapshotHeader | null,
  opts?: { maxWaitMs?: number; pollIntervalMs?: number },
): Promise<{ snapshot: EpochSnapshotHeader | null; stillPersisting: boolean }> {
  if (!initial || initial.status !== "persisting") {
    return { snapshot: initial, stillPersisting: false };
  }
  if (process.env.SPLITTER_SNAPSHOT_MODE !== "true") {
    return { snapshot: null, stillPersisting: false };
  }

  const maxWaitMs = Math.max(
    0,
    opts?.maxWaitMs ?? DEFAULT_SNAPSHOT_PERSISTING_WAIT_MS,
  );
  const pollIntervalMs = Math.max(
    10,
    opts?.pollIntervalMs ?? DEFAULT_SNAPSHOT_PERSISTING_POLL_MS,
  );
  const waitUntil = Date.now() + maxWaitMs;
  let current: EpochSnapshotHeader | null = initial;

  while (current?.status === "persisting" && Date.now() < waitUntil) {
    const sleepMs = Math.min(pollIntervalMs, Math.max(10, waitUntil - Date.now()));
    await new Promise((resolve) => setTimeout(resolve, sleepMs));
    current = await prisma.reputationSnapshot
      .findUnique({
        where: { epochDate },
        select: {
          id: true,
          epochYyyymmdd: true,
          reputationRoot: true,
          manifestCidHash: true,
          leafCount: true,
          status: true,
        },
      })
      .catch(() => current);
  }

  if (current && current.status !== "persisting") {
    return { snapshot: current, stillPersisting: false };
  }
  return { snapshot: null, stillPersisting: true };
}

/**
 * Runs the 1%/day (dailyDistributionBps / 10_000) distribution for a single prize pool.
 * Idempotent per (poolId, epochDate) UTC day.
 */
export async function distributePoolForEpoch(
  poolId: string,
  epochDate = getUtcEpochDate(),
  options?: DistributePoolOptions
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

  if (
    totalBalance < MIN_POOL_DISTRIBUTION_MICRO_USDC ||
    fullDailyBudget <= BigInt(0)
  ) {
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

  const dayWindow =
    getDailyWindowForEpochDate(epochDate) ?? getCompletedDailyWindow();
  const candidateLimit = Math.min(100, Math.max(pool.topN * 3, pool.topN + 20));
  const candidates = await getTopCommentersForPool(
    pool.topicType as PrizePoolTopicType,
    pool.topicKey,
    candidateLimit,
    { since: dayWindow.since, until: dayWindow.until }
  );
  // Enforce the 100-comment Proof of Humanity payout gate:
  // users with < 100 total comments OR active Humanity Protocol / Gitcoin Passport / World ID stay eligible.
  const [eligibleUserIds, rawEpochSnapshot] = await Promise.all([
    filterPrizePoolEligibleUserIds(candidates.map((c) => c.userId)),
    options?.prefetched && "epochSnapshot" in options.prefetched
      ? Promise.resolve(options.prefetched.epochSnapshot ?? null)
      : prisma.reputationSnapshot
          .findUnique({
            where: { epochDate },
            select: {
              id: true,
              epochYyyymmdd: true,
              reputationRoot: true,
              manifestCidHash: true,
              leafCount: true,
              status: true,
            },
          })
          .catch(() => null),
  ]);
  let epochSnapshot =
    rawEpochSnapshot &&
    ("status" in rawEpochSnapshot ? rawEpochSnapshot.status !== "persisting" : true)
      ? rawEpochSnapshot
      : null;

  // M-9: When SPLITTER_SNAPSHOT_MODE=true and snapshot is still "persisting", poll briefly
  // rather than silently falling back to legacy sync without PoH cross-check.
  if (
    !epochSnapshot &&
    rawEpochSnapshot &&
    "status" in rawEpochSnapshot &&
    rawEpochSnapshot.status === "persisting" &&
    process.env.SPLITTER_SNAPSHOT_MODE === "true" &&
    !(options?.prefetched && "epochSnapshot" in options.prefetched)
  ) {
    const waited = await waitForPersistingSnapshot(
      epochDate,
      rawEpochSnapshot as EpochSnapshotHeader,
      {
        maxWaitMs: options?.snapshotWaitTimeoutMs,
        pollIntervalMs: options?.snapshotPollIntervalMs,
      },
    );
    if (waited.stillPersisting) {
      throw new Error(
        `ReputationSnapshot for ${epochDate} is still persisting; deferring SPLITTER_SNAPSHOT_MODE distribution`,
      );
    }
    epochSnapshot = waited.snapshot;
  }

  // Cross-verify candidate wallets against the anchored epoch ReputationSnapshot (when present)
  // so cross-site PoH eligibility and Merkle proofs are bound directly to the daily distribution.
  type SnapshotProofRow = {
    walletAddress: string;
    pohEligible: boolean;
    leafHex: string;
    leafHash: string;
    leafIndex: number;
    merkleProof: unknown;
  };
  const snapshotEntryByWallet = new Map<string, SnapshotProofRow>();
  if (epochSnapshot) {
    const candidateWallets = Array.from(
      new Set(
        candidates
          .map((c) => c.walletAddress?.trim())
          .filter((w): w is string => Boolean(w))
      )
    );
    if (candidateWallets.length > 0) {
      const entries = await prisma.reputationSnapshotEntry
        .findMany({
          where: {
            snapshotId: epochSnapshot.id,
            walletAddress: { in: candidateWallets },
          },
          select: {
            walletAddress: true,
            pohEligible: true,
            leafHex: true,
            leafHash: true,
            leafIndex: true,
            merkleProof: true,
          },
        })
        .catch(() => [] as SnapshotProofRow[]);
      for (const entry of entries) {
        snapshotEntryByWallet.set(entry.walletAddress, entry);
      }
    }
  }

  const perSlotBps = Math.round(10_000 / Math.max(1, pool.topN));
  const ranked = candidates
    .filter((c) => {
      if (!eligibleUserIds.has(c.userId)) return false;
      const wallet = c.walletAddress?.trim();
      if (wallet) {
        const snapEntry = snapshotEntryByWallet.get(wallet);
        if (snapEntry && !snapEntry.pohEligible) {
          return false;
        }
      }
      return true;
    })
    .slice(0, pool.topN)
    .map((c, idx) => ({
      ...c,
      rank: idx + 1,
      shareBps: perSlotBps,
    }));
  // C-10: Compute Solana & Ethereum daily budgets independently so hybrid pools create
  // a dedicated `:eth` distribution row (never locking ETH shares behind `solanaTxSig`).
  const solDailyBudget =
    (pool.solanaBalanceMicroUsdc * BigInt(pool.dailyDistributionBps)) / BigInt(10000);
  const ethDailyBudget =
    (pool.ethBalanceMicroUsdc * BigInt(pool.dailyDistributionBps)) / BigInt(10000);

  let solAllocations =
    solDailyBudget > BigInt(0)
      ? computeTopNPoolSplit(ranked, solDailyBudget, pool.topN)
      : [];
  let ethAllocations =
    ethDailyBudget > BigInt(0)
      ? computeTopNPoolSplit(ranked, ethDailyBudget, pool.topN)
      : [];

  let solDrip = solAllocations.reduce((sum, a) => sum + a.amountMicroUsdc, BigInt(0));
  if (solDrip > pool.solanaBalanceMicroUsdc) {
    solAllocations = computeTopNPoolSplit(ranked, pool.solanaBalanceMicroUsdc, pool.topN);
    solDrip = solAllocations.reduce((sum, a) => sum + a.amountMicroUsdc, BigInt(0));
  }
  let ethDrip = ethAllocations.reduce((sum, a) => sum + a.amountMicroUsdc, BigInt(0));
  if (ethDrip > pool.ethBalanceMicroUsdc) {
    ethAllocations = computeTopNPoolSplit(ranked, pool.ethBalanceMicroUsdc, pool.topN);
    ethDrip = ethAllocations.reduce((sum, a) => sum + a.amountMicroUsdc, BigInt(0));
  }

  const isHybridPool = solDrip > BigInt(0) && ethDrip > BigInt(0);
  const primaryAllocations = solDrip > BigInt(0) ? solAllocations : ethAllocations;
  const combinedAllocations = isHybridPool
    ? ranked.map((r, idx) => ({
        ...r,
        amountMicroUsdc:
          (solAllocations[idx]?.amountMicroUsdc ?? BigInt(0)) +
          (ethAllocations[idx]?.amountMicroUsdc ?? BigInt(0)),
      }))
    : primaryAllocations;

  const actualDailyDistribution = solDrip + ethDrip;
  if (primaryAllocations.length === 0 || actualDailyDistribution <= BigInt(0)) {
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

  // C-10: Gate on-chain Solana Multi-Splitter sync strictly on `solDrip > 0n`, valid
  // Solana winner wallets, configured operator/program, AND verified on-chain reserve
  // solvency (`expectedOnChainDrip >= solDrip`) so ETH-only or underfunded pools never drip 0.
  const operator = loadSolanaOperatorKeypair();
  const seenSolWallets = new Set<string>();
  const solHolders: typeof primaryAllocations = [];
  if (solDrip > BigInt(0)) {
    for (const a of solAllocations) {
      const w = a.walletAddress?.trim();
      if (!w || !isValidSolanaAddress(w) || seenSolWallets.has(w)) continue;
      seenSolWallets.add(w);
      solHolders.push(a);
    }
  }

  let canAttemptSolanaSync = false;
  if (
    solDrip > BigInt(0) &&
    solHolders.length > 0 &&
    isSolanaSplitterOperatorConfigured(operator)
  ) {
    try {
      // H-V4-21: Decode on-chain PrizePoolState (last_drip_ts + 82_800 <= now, owner, daily_bps)
      // AND reserve vault balance BEFORE committing `pending_sync` so TooSoonToDrip / owner drift
      // never locks user earnings in `sync_failed`.
      let onChain = await fetchOnChainPrizePoolState(
        pool.topicType,
        pool.topicKey,
        operator
      );
      // H-5: Lazily initialize on-chain Multi-Splitter PDA if a direct PDA deposit pre-funded
      // `reserve_vault` before `initialize_pool` ran (Anchor uses `init_if_needed` on the ATA).
      if (onChain && !onChain.exists && onChain.reserveVaultBalance > BigInt(0)) {
        try {
          const initRes = await initializeSolanaMultiSplitterPool({
            topicType: pool.topicType,
            topicKey: pool.topicKey,
            dailyBps: pool.dailyDistributionBps,
            operator,
          });
          if (initRes) {
            if (
              initRes.splitterPda !== pool.solanaSplitterPda ||
              initRes.reserveAuthorityPda !== pool.solanaReserveAddress
            ) {
              await prisma.prizePool
                .update({
                  where: { id: pool.id },
                  data: {
                    solanaSplitterPda: initRes.splitterPda,
                    solanaReserveAddress: initRes.reserveAuthorityPda,
                  },
                })
                .catch(() => {});
            }
            onChain = await fetchOnChainPrizePoolState(
              pool.topicType,
              pool.topicKey,
              operator
            );
          }
        } catch (initErr) {
          console.warn(
            `[prize-pools] lazy Solana splitter init failed for ${pool.topicType}:${pool.topicKey} (${epochDate}):`,
            redactRpcError(initErr)
          );
        }
      }
      if (onChain && onChain.exists && onChain.poolState) {
        const nowSec = BigInt(Math.floor(Date.now() / 1000));
        const cooldownReady =
          onChain.poolState.lastDripTs === BigInt(0) ||
          onChain.poolState.lastDripTs + SPLITTER_MIN_DRIP_INTERVAL_SECONDS <= nowSec;
        const ownerMatches =
          !onChain.operatorAddress || onChain.poolState.owner === onChain.operatorAddress;
        const effectiveBps = onChain.poolState.dailyBps || pool.dailyDistributionBps;

        if (!ownerMatches) {
          console.warn(
            `[prize-pools] skipping Solana splitter sync for ${pool.topicType}:${pool.topicKey} (${epochDate}): on-chain owner mismatch (${onChain.poolState.owner} != ${onChain.operatorAddress})`
          );
        } else if (!cooldownReady) {
          console.warn(
            `[prize-pools] skipping Solana splitter sync for ${pool.topicType}:${pool.topicKey} (${epochDate}): on-chain drip cooldown active (lastDripTs=${onChain.poolState.lastDripTs}, now=${nowSec})`
          );
        } else {
          const onChainReserveBal = onChain.reserveVaultBalance;
          const expectedForAll = computeExpectedOnChainDrip(
            onChainReserveBal,
            effectiveBps,
            solAllocations.length
          );
          const expectedForHolders = computeExpectedOnChainDrip(
            onChainReserveBal,
            effectiveBps,
            solHolders.length
          );
          const solHoldersTarget = solHolders.reduce(
            (sum, a) => sum + a.amountMicroUsdc,
            BigInt(0)
          );
          if (
            expectedForHolders > BigInt(0) &&
            expectedForAll >= solDrip &&
            expectedForHolders >= solHoldersTarget
          ) {
            canAttemptSolanaSync = true;
          } else {
            console.warn(
              `[prize-pools] skipping Solana splitter sync for ${pool.topicType}:${pool.topicKey} (${epochDate}): onChainReserve=${onChainReserveBal} expectedAll=${expectedForAll} solDrip=${solDrip} expectedHolders=${expectedForHolders} holdersTarget=${solHoldersTarget}`
            );
          }
        }
      } else if (onChain) {
        console.warn(
          `[prize-pools] skipping Solana splitter sync for ${pool.topicType}:${pool.topicKey} (${epochDate}): on-chain pool PDA not initialized yet`
        );
      }
    } catch (reserveErr) {
      console.warn(
        `[prize-pools] Solana on-chain state check failed for ${pool.topicType}:${pool.topicKey}; falling back off-chain:`,
        redactRpcError(reserveErr)
      );
    }
  }

  // C-10: Commit DB `pending_sync` (and separate `:eth` row if hybrid) BEFORE any Solana RPC
  // or RISC Zero / IPFS / Memo call so a serverless timeout can never drop DB state and double-drip.
  let primaryDistId = "";
  let updatedPool: Awaited<ReturnType<typeof prisma.prizePool.update>>;
  try {
    const committed = await prisma.$transaction(async (tx) => {
      const primaryDist = await tx.prizePoolDistribution.create({
        data: {
          poolId: pool.id,
          epochDate,
          poolBalanceMicroUsdc: totalBalance,
          distributedMicroUsdc: isHybridPool ? solDrip : actualDailyDistribution,
          solanaDripMicroUsdc: solDrip,
          ethDripMicroUsdc: isHybridPool ? BigInt(0) : ethDrip,
          recipientCount: primaryAllocations.length,
          solanaTxSig: null,
          reputationSnapshotId: epochSnapshot?.id ?? null,
          reputationRoot: epochSnapshot?.reputationRoot ?? null,
          status: canAttemptSolanaSync ? "pending_sync" : "completed",
        },
      });

      await tx.prizePoolEarning.createMany({
        data: primaryAllocations.map((a) => ({
          distributionId: primaryDist.id,
          poolId: pool.id,
          userId: a.userId,
          rank: a.rank,
          scoreWeight: a.score,
          amountMicroUsdc: a.amountMicroUsdc,
          payoutChain: solDrip > BigInt(0) ? "solana" : a.preferredPayoutChain,
          payoutAddress:
            solDrip > BigInt(0)
              ? a.walletAddress
              : a.preferredPayoutChain === "ethereum"
                ? a.ethWalletAddress
                : a.walletAddress,
          settledOnSolanaSplitter: false,
          status: "accrued",
        })),
      });

      if (isHybridPool && ethAllocations.length > 0 && ethDrip > BigInt(0)) {
        const ethDist = await tx.prizePoolDistribution.create({
          data: {
            poolId: pool.id,
            epochDate: `${epochDate}:eth`,
            poolBalanceMicroUsdc: pool.ethBalanceMicroUsdc,
            distributedMicroUsdc: ethDrip,
            solanaDripMicroUsdc: BigInt(0),
            ethDripMicroUsdc: ethDrip,
            recipientCount: ethAllocations.length,
            solanaTxSig: null,
            reputationSnapshotId: epochSnapshot?.id ?? null,
            reputationRoot: epochSnapshot?.reputationRoot ?? null,
            status: "completed",
          },
        });

        await tx.prizePoolEarning.createMany({
          data: ethAllocations.map((a) => ({
            distributionId: ethDist.id,
            poolId: pool.id,
            userId: a.userId,
            rank: a.rank,
            scoreWeight: a.score,
            amountMicroUsdc: a.amountMicroUsdc,
            payoutChain: "ethereum",
            payoutAddress: a.ethWalletAddress,
            settledOnSolanaSplitter: false,
            status: "accrued",
          })),
        });
      }

      const nextPool = await tx.prizePool.update({
        where: { id: pool.id },
        data: {
          solanaBalanceMicroUsdc: { decrement: solDrip },
          ethBalanceMicroUsdc: { decrement: ethDrip },
          totalDistributedMicroUsdc: { increment: actualDailyDistribution },
          lastDistributedAt: new Date(),
        },
      });

      return { primaryDistId: primaryDist.id, nextPool };
    });
    primaryDistId = committed.primaryDistId;
    updatedPool = committed.nextPool;
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      const existingDist = await prisma.prizePoolDistribution.findUnique({
        where: { poolId_epochDate: { poolId: pool.id, epochDate } },
      });
      return {
        poolId: pool.id,
        topicType: pool.topicType,
        topicKey: pool.topicKey,
        epochDate,
        status: "skipped_already_done",
        distributedMicroUsdc: existingDist?.distributedMicroUsdc.toString() ?? "0",
        recipientCount: existingDist?.recipientCount ?? 0,
      };
    }
    throw err;
  }

  // Step 2 (post-commit): Execute on-chain Solana Multi-Splitter sync ONLY when gated above.
  if (canAttemptSolanaSync) {
    let solanaOnChainTxSig: string | null = null;
    let solanaSplitterPda: string | null = pool.solanaSplitterPda;
    let syncedUserIds: string[] = [];
    let settledOnChain = false;
    let syncThrew = false;

    try {
      let skipLegacyFallback = false;

      if (
        process.env.SPLITTER_SNAPSHOT_MODE === "true" &&
        epochSnapshot &&
        epochSnapshot.manifestCidHash &&
        epochSnapshot.leafCount > 0
      ) {
        const winnerProofs: SnapshotWinnerProofArg[] = [];
        const proofUserIds: string[] = [];
        for (const alloc of solHolders) {
          const wallet = alloc.walletAddress?.trim();
          if (!wallet) continue;
          const snapEntry = snapshotEntryByWallet.get(wallet);
          if (!snapEntry || !snapEntry.pohEligible) continue;
          let proofArr: string[];
          try {
            proofArr = await resolveSnapshotEntryMerkleProof({
              snapshotId: epochSnapshot.id,
              leafIndex: snapEntry.leafIndex,
              leafHash: snapEntry.leafHash,
              storedProof: snapEntry.merkleProof,
              expectedRoot: epochSnapshot.reputationRoot,
              leafCount: epochSnapshot.leafCount,
            });
          } catch (proofErr) {
            console.warn(
              `[prize-pools] skipping snapshot proof for ${wallet}:`,
              redactRpcError(proofErr),
            );
            continue;
          }
          winnerProofs.push({
            walletAddress: wallet,
            leafBytes: snapEntry.leafHex,
            leafIndex: snapEntry.leafIndex,
            merkleProof: proofArr,
          });
          proofUserIds.push(alloc.userId);
        }

        if (winnerProofs.length > 0) {
          const snapRes = await syncSolanaMultiSplitterFromSnapshot({
            topicType: pool.topicType,
            topicKey: pool.topicKey,
            dailyBps: pool.dailyDistributionBps,
            epochYyyymmdd: epochSnapshot.epochYyyymmdd,
            reputationRoot: epochSnapshot.reputationRoot,
            manifestCidHash: epochSnapshot.manifestCidHash,
            leafCount: epochSnapshot.leafCount,
            winnerProofs,
            operator,
          });
          // M-V4-23: Handle distinct typed outcomes; only fall back to legacy sync on `not_supported`
          if (snapRes.outcome === "synced") {
            skipLegacyFallback = true;
            solanaSplitterPda = snapRes.splitterPda;
            syncedUserIds = proofUserIds;
            settledOnChain = true;
            solanaOnChainTxSig = snapRes.txSig;
          } else if (snapRes.outcome === "already_dripped") {
            skipLegacyFallback = true;
            solanaSplitterPda = snapRes.splitterPda;
            syncedUserIds = proofUserIds;
            settledOnChain = true;
          }
        }
      }

      if (!skipLegacyFallback) {
        const dailyRes = await syncSolanaMultiSplitterDaily({
          topicType: pool.topicType,
          topicKey: pool.topicKey,
          dailyBps: pool.dailyDistributionBps,
          topShareholders: solHolders.map((a) => ({
            walletAddress: a.walletAddress as string,
            shares: 1,
          })),
          operator,
        });
        if (dailyRes) {
          solanaOnChainTxSig = dailyRes.txSig;
          solanaSplitterPda = dailyRes.splitterPda;
          syncedUserIds = solHolders.map((a) => a.userId);
          settledOnChain = true;
        }
      }
    } catch (err) {
      syncThrew = true;
      console.error("[prize-pools] on-chain Solana splitter sync error:", redactRpcError(err));
    }

    try {
      if (settledOnChain) {
        await prisma.$transaction(async (tx) => {
          await tx.prizePoolDistribution.update({
            where: { id: primaryDistId },
            data: {
              ...(solanaOnChainTxSig ? { solanaTxSig: solanaOnChainTxSig } : {}),
              status: "completed",
            },
          });
          if (syncedUserIds.length > 0) {
            // M-11: Stamp immutable `settledOnSolanaSplitter: true` ONLY on earnings whose
            // wallet actually received shares on-chain in this epoch.
            await tx.prizePoolEarning.updateMany({
              where: {
                distributionId: primaryDistId,
                userId: { in: syncedUserIds },
              },
              data: {
                settledOnSolanaSplitter: true,
                payoutChain: "solana",
              },
            });
          }
          if (solanaSplitterPda && solanaSplitterPda !== pool.solanaSplitterPda) {
            await tx.prizePool.update({
              where: { id: pool.id },
              data: { solanaSplitterPda },
            });
          }
        });
      } else {
        await prisma.prizePoolDistribution.update({
          where: { id: primaryDistId },
          data: { status: syncThrew ? "sync_failed" : "completed" },
        });
      }
    } catch (finalizeErr) {
      console.error(
        "[prize-pools] post-sync distribution DB update failed:",
        redactRpcError(finalizeErr)
      );
    }
  }

  // Step 3 (best-effort post-commit): Pin & anchor auditable daily Top-30 tally receipt
  // (IPFS + optional RISC Zero receipt + Solana Memo v2) and attach pointers to primaryDist.
  try {
    const [commentBatches, actionBatches] = await Promise.all([
      options?.prefetched?.commentBatches
        ? Promise.resolve(options.prefetched.commentBatches)
        : prisma.protocolBatch.findMany({
            where: {
              createdAt: { gte: dayWindow.since, lt: dayWindow.until },
            },
            orderBy: { createdAt: "asc" },
            select: {
              appId: true,
              merkleRoot: true,
              manifestCid: true,
              commitTxSignature: true,
            },
          }),
      options?.prefetched?.actionBatches
        ? Promise.resolve(options.prefetched.actionBatches)
        : prisma.protocolActionBatch.findMany({
            where: {
              createdAt: { gte: dayWindow.since, lt: dayWindow.until },
            },
            orderBy: { createdAt: "asc" },
            select: {
              appId: true,
              merkleRoot: true,
              bundleCid: true,
              commitTxSignature: true,
            },
          }),
    ]);

    let zkProof: {
      proofCid: string;
      proofArweaveTxId: string | null;
      imageId: string;
      proofMode: string;
      journalHash: string;
      claimDigest: string;
      dailyVoteRoot?: string;
      winnerCount?: number;
    } | null = null;
    let proofCid: string | null = null;
    let proofArweaveTxId: string | null = null;

    if (isRisc0ProverConfigured()) {
      try {
        const witness = await buildPoolTallyWitness({
          epochDate,
          topicType: pool.topicType as PrizePoolTopicType,
          topicKey: pool.topicKey,
          since: dayWindow.since,
          until: dayWindow.until,
        });
        if (witness) {
          // C-V4-11 & H-12: Compute zkTimeoutMs dynamically right before proving using the
          // absolute wall-clock deadline (skipping ZK if < 5s remain), and guard `proveFn`
          // with `.catch(() => null)` so post-timeout rejections never become unhandledRejections.
          let zkTimeoutMs = options?.zkProveTimeoutMs ?? 45_000;
          if (typeof options?.deadlineMs === "number") {
            const remainingForZkMs = options.deadlineMs - Date.now() - 10_000;
            zkTimeoutMs =
              remainingForZkMs < MIN_ZK_PROVE_WINDOW_MS
                ? 0
                : Math.min(45_000, remainingForZkMs);
          }

          let proven: Awaited<ReturnType<typeof proveDailyTallyViaRailway>> | null =
            null;
          if (zkTimeoutMs >= MIN_ZK_PROVE_WINDOW_MS) {
            const zkMaxAttempts = options?.zkMaxAttempts ?? 1;
            const proveFn = proveDailyTallyViaRailway as (
              w: typeof witness,
              opts?: { timeoutMs?: number; maxAttempts?: number },
            ) => Promise<Awaited<ReturnType<typeof proveDailyTallyViaRailway>>>;
            let zkTimer: ReturnType<typeof setTimeout> | null = null;
            proven = await Promise.race([
              proveFn(witness, {
                timeoutMs: zkTimeoutMs,
                maxAttempts: zkMaxAttempts,
              }).catch((zkErr) => {
                console.error(
                  "[prize-pools] Railway RISC Zero proof error:",
                  redactRpcError(zkErr),
                );
                return null;
              }),
              new Promise<null>((resolve) => {
                zkTimer = setTimeout(() => resolve(null), zkTimeoutMs + 1_000);
              }),
            ]).finally(() => {
              if (zkTimer) clearTimeout(zkTimer);
            });
          } else {
            console.warn(
              `[prize-pools] skipping RISC Zero proof for ${pool.topicType}:${pool.topicKey} (${epochDate}): insufficient deadline budget`,
            );
          }

          if (proven) {
            const expectedWallets = combinedAllocations.map((a) => a.walletAddress ?? null);
            const provenWallets = (proven.winners ?? []).map((w) => w.wallet);
            const winnersMatch =
              proven.winnerCount === combinedAllocations.length &&
              provenWallets.length === combinedAllocations.length &&
              provenWallets.every((w, idx) => expectedWallets[idx] === w);
            if (!winnersMatch) {
              console.warn(
                `[prize-pools] ZK witness winners diverge from DB payout allocations for ${pool.topicType}:${pool.topicKey} (${epochDate}): zkWinnerCount=${proven.winnerCount} dbAllocations=${combinedAllocations.length} — omitting divergent zkProof`,
              );
            } else {
              zkProof = {
                proofCid: proven.proofCid,
                proofArweaveTxId: proven.proofArweaveTxId,
                imageId: proven.imageId,
                proofMode: proven.proofMode,
                journalHash: proven.journalHash,
                claimDigest: proven.claimDigest,
                dailyVoteRoot: proven.dailyVoteRoot,
                winnerCount: proven.winnerCount,
              };
              proofCid = proven.proofCid;
              proofArweaveTxId = proven.proofArweaveTxId;
            }
          }
        }
      } catch (zkErr) {
        console.error("[prize-pools] Railway RISC Zero proof skipped:", redactRpcError(zkErr));
      }
    }

    const tallyRes = await anchorDailyTallyReceipt({
      epochDate,
      topicType: pool.topicType,
      topicKey: pool.topicKey,
      windowStartIso: dayWindow.since.toISOString(),
      windowEndIso: dayWindow.until.toISOString(),
      commentBatches,
      actionBatches,
      top30: combinedAllocations.map((a) => ({
        rank: a.rank,
        wallet: a.walletAddress,
        ethWallet: a.ethWalletAddress,
        score: a.score,
        commentCount: a.commentCount,
        shareBps: a.shareBps,
        amountMicroUsdc: a.amountMicroUsdc.toString(),
      })),
      zkProof,
    });

    await prisma.prizePoolDistribution.update({
      where: { id: primaryDistId },
      data: {
        dailyVoteRoot: tallyRes.dailyVoteRoot,
        tallyReceiptCid: tallyRes.receiptCid,
        tallyArweaveTxId: tallyRes.receiptArweaveTxId,
        tallyTxSignature: tallyRes.txSignature,
        proofCid,
        proofArweaveTxId,
      },
    });
  } catch (err) {
    console.error("[prize-pools] daily tally receipt anchor error:", redactRpcError(err));
  }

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
    recipientCount: combinedAllocations.length,
  };
}

export const DEFAULT_DISTRIBUTE_BATCH_SIZE = 10;
export const MAX_DISTRIBUTE_BATCH_SIZE = 50;
export const DEFAULT_DISTRIBUTE_TIME_BUDGET_MS = 200_000;
const MIN_DISTRIBUTE_TIME_BUDGET_MS = 5_000;
const MAX_DISTRIBUTE_TIME_BUDGET_MS = 3_600_000;

export interface DistributeAllEligiblePoolsOptions {
  cursorPoolId?: string | null;
  batchSize?: number;
  timeBudgetMs?: number;
  epochDate?: string;
  /** Max time to wait when SPLITTER_SNAPSHOT_MODE=true sees a "persisting" snapshot (M-9). */
  snapshotWaitTimeoutMs?: number;
  snapshotPollIntervalMs?: number;
}

export interface DistributeAllEligiblePoolsResult {
  epochDate: string;
  results: PoolDistributionResult[];
  processedCount: number;
  distributedCount: number;
  skippedCount: number;
  errorCount: number;
  erroredPoolIds?: string[];
  totalDistributedMicroUsdc: string;
  remainingCount: number;
  hasMore: boolean;
  nextCursorPoolId: string | null;
  timedOutBudget: boolean;
  snapshotPersistingDeferred?: boolean;
  elapsedMs: number;
}

export async function distributeAllEligiblePools(
  epochDateOrOptions?: string | DistributeAllEligiblePoolsOptions,
  maybeOptions?: DistributeAllEligiblePoolsOptions,
): Promise<DistributeAllEligiblePoolsResult> {
  const startedAt = Date.now();
  const opts: DistributeAllEligiblePoolsOptions =
    typeof epochDateOrOptions === "object" && epochDateOrOptions !== null
      ? epochDateOrOptions
      : (maybeOptions ?? {});

  const epochDate =
    opts.epochDate?.trim() ||
    (typeof epochDateOrOptions === "string" && epochDateOrOptions.trim()
      ? epochDateOrOptions.trim()
      : getUtcEpochDate());
  const cursorPoolId = opts.cursorPoolId?.trim() || null;

  const rawBatchSize = opts.batchSize ?? DEFAULT_DISTRIBUTE_BATCH_SIZE;
  const batchSize = Number.isFinite(rawBatchSize)
    ? Math.max(1, Math.min(MAX_DISTRIBUTE_BATCH_SIZE, Math.trunc(rawBatchSize)))
    : DEFAULT_DISTRIBUTE_BATCH_SIZE;

  const rawBudget = opts.timeBudgetMs ?? DEFAULT_DISTRIBUTE_TIME_BUDGET_MS;
  const timeBudgetMs = Number.isFinite(rawBudget)
    ? Math.max(
        MIN_DISTRIBUTE_TIME_BUDGET_MS,
        Math.min(MAX_DISTRIBUTE_TIME_BUDGET_MS, Math.trunc(rawBudget)),
      )
    : DEFAULT_DISTRIBUTE_TIME_BUDGET_MS;

  const dayWindow =
    getDailyWindowForEpochDate(epochDate) ?? getCompletedDailyWindow();

  // Order funded pending pools deterministically by `id: "asc"`, strictly after `cursorPoolId`,
  // skipping any pool that already has a `PrizePoolDistribution` row for `epochDate`.
  const eligiblePendingWhere: Prisma.PrizePoolWhereInput = {
    OR: [
      { solanaBalanceMicroUsdc: { gt: BigInt(0) } },
      { ethBalanceMicroUsdc: { gt: BigInt(0) } },
    ],
    ...(cursorPoolId ? { id: { gt: cursorPoolId } } : {}),
    distributions: {
      none: { epochDate },
    },
  };

  const [fetchedPools, totalPendingFromCursor] = await Promise.all([
    prisma.prizePool.findMany({
      where: eligiblePendingWhere,
      orderBy: { id: "asc" },
      take: batchSize + 1,
      select: { id: true, topicType: true, topicKey: true },
    }),
    typeof prisma.prizePool.count === "function"
      ? prisma.prizePool.count({ where: eligiblePendingWhere })
      : Promise.resolve<number | null>(null),
  ]);

  const hasMoreBeyondBatch = fetchedPools.length > batchSize;
  const batchPools = fetchedPools.slice(0, batchSize);

  if (batchPools.length === 0) {
    return {
      epochDate,
      results: [],
      processedCount: 0,
      distributedCount: 0,
      skippedCount: 0,
      errorCount: 0,
      totalDistributedMicroUsdc: "0",
      remainingCount: 0,
      hasMore: false,
      nextCursorPoolId: null,
      timedOutBudget: false,
      elapsedMs: Date.now() - startedAt,
    };
  }

  // M-V4-37: Hoist epoch-wide batch and snapshot lookups ONCE outside the pool loop
  const [rawEpochSnapshot, commentBatches, actionBatches] = await Promise.all([
    prisma.reputationSnapshot
      .findUnique({
        where: { epochDate },
        select: {
          id: true,
          epochYyyymmdd: true,
          reputationRoot: true,
          manifestCidHash: true,
          leafCount: true,
          status: true,
        },
      })
      .catch(() => null),
    prisma.protocolBatch.findMany({
      where: { createdAt: { gte: dayWindow.since, lt: dayWindow.until } },
      orderBy: { createdAt: "asc" },
      select: {
        appId: true,
        merkleRoot: true,
        manifestCid: true,
        commitTxSignature: true,
      },
    }),
    prisma.protocolActionBatch.findMany({
      where: { createdAt: { gte: dayWindow.since, lt: dayWindow.until } },
      orderBy: { createdAt: "asc" },
      select: {
        appId: true,
        merkleRoot: true,
        bundleCid: true,
        commitTxSignature: true,
      },
    }),
  ]);

  const deadlineMs = startedAt + timeBudgetMs;

  // M-9: If SPLITTER_SNAPSHOT_MODE=true and snapshot is "persisting", poll briefly
  // (up to 15s, bounded by deadline) or defer the batch instead of silently falling back.
  let epochSnapshot: EpochSnapshotHeader | null =
    rawEpochSnapshot && rawEpochSnapshot.status !== "persisting"
      ? rawEpochSnapshot
      : null;

  if (
    !epochSnapshot &&
    rawEpochSnapshot?.status === "persisting" &&
    process.env.SPLITTER_SNAPSHOT_MODE === "true"
  ) {
    const waitCapMs = Math.min(
      opts.snapshotWaitTimeoutMs ?? DEFAULT_SNAPSHOT_PERSISTING_WAIT_MS,
      Math.max(0, deadlineMs - Date.now() - MIN_POOL_LOOP_REMAINING_MS),
    );
    const waited = await waitForPersistingSnapshot(epochDate, rawEpochSnapshot, {
      maxWaitMs: waitCapMs,
      pollIntervalMs: opts.snapshotPollIntervalMs,
    });
    if (waited.stillPersisting) {
      console.warn(
        `[prize-pools] deferring distributeAllEligiblePools batch for ${epochDate}: ReputationSnapshot is still "persisting" while SPLITTER_SNAPSHOT_MODE=true`,
      );
      const deferredRemaining =
        typeof totalPendingFromCursor === "number"
          ? totalPendingFromCursor
          : batchPools.length + (hasMoreBeyondBatch ? 1 : 0);
      return {
        epochDate,
        results: [],
        processedCount: 0,
        distributedCount: 0,
        skippedCount: 0,
        errorCount: 0,
        totalDistributedMicroUsdc: "0",
        remainingCount: deferredRemaining,
        hasMore: true,
        nextCursorPoolId: cursorPoolId,
        timedOutBudget: false,
        snapshotPersistingDeferred: true,
        elapsedMs: Date.now() - startedAt,
      };
    }
    epochSnapshot = waited.snapshot;
  }

  const prefetched: EpochPrefetchedData = {
    epochSnapshot,
    commentBatches,
    actionBatches,
  };

  const results: PoolDistributionResult[] = [];
  const transientErroredPools: Array<{
    pool: (typeof batchPools)[number];
    resultIndex: number;
  }> = [];
  let processedCount = 0;
  let lastProcessedPoolId: string | null = null;
  let timedOutBudget = false;

  for (const p of batchPools) {
    // H-12: Enforce absolute wall-clock deadline with >= 25s headroom before starting a pool.
    const remainingBeforePoolMs = deadlineMs - Date.now();
    if (remainingBeforePoolMs < MIN_POOL_LOOP_REMAINING_MS) {
      timedOutBudget = true;
      break;
    }

    try {
      results.push(
        await distributePoolForEpoch(p.id, epochDate, {
          prefetched,
          deadlineMs,
          zkMaxAttempts: 1,
        }),
      );
    } catch (err) {
      const safeErr = redactRpcError(err);
      // L-V4-11: Label unexpected errors explicitly as `"error"` instead of `"skipped_empty"`
      const resultIndex = results.length;
      results.push({
        poolId: p.id,
        topicType: p.topicType,
        topicKey: p.topicKey,
        epochDate,
        status: "error",
        distributedMicroUsdc: "0",
        recipientCount: 0,
        error: safeErr,
      });
      transientErroredPools.push({ pool: p, resultIndex });
      console.error("[prize-pools] distribute error for pool", p.id, safeErr);
    }

    processedCount += 1;
    lastProcessedPoolId = p.id;
  }

  // M-8: Perform a bounded single retry for transient pre-commit errored pools before
  // advancing the cursor past them (up to 3 pools when deadline permits).
  const maxRetriesInBatch = Math.min(3, transientErroredPools.length);
  for (let i = 0; i < maxRetriesInBatch; i++) {
    if (deadlineMs - Date.now() < MIN_POOL_LOOP_REMAINING_MS) {
      break;
    }
    const { pool: failedPool, resultIndex } = transientErroredPools[i];
    try {
      const retryResult = await distributePoolForEpoch(failedPool.id, epochDate, {
        prefetched,
        deadlineMs,
        zkMaxAttempts: 1,
      });
      results[resultIndex] = retryResult;
    } catch (retryErr) {
      const safeRetryErr = redactRpcError(retryErr);
      results[resultIndex] = {
        ...results[resultIndex],
        error: safeRetryErr,
      };
    }
  }

  let distributedCount = 0;
  let skippedCount = 0;
  let errorCount = 0;
  const erroredPoolIds: string[] = [];
  let totalDistributedMicroUsdc = BigInt(0);
  for (const r of results) {
    if (r.status === "distributed") {
      distributedCount += 1;
      totalDistributedMicroUsdc += BigInt(r.distributedMicroUsdc);
    } else if (r.status === "error") {
      errorCount += 1;
      erroredPoolIds.push(r.poolId);
    } else {
      skippedCount += 1;
    }
  }

  if (erroredPoolIds.length > 0) {
    console.error(
      "[prize-pools] ALERT: pool distribution failed after bounded retry",
      JSON.stringify({
        alert: "prize_pool_distribution_errored",
        epochDate,
        errorCount,
        erroredPoolIds,
      }),
    );
  }

  const unattemptedInBatch = batchPools.length - processedCount;
  const remainingCount =
    typeof totalPendingFromCursor === "number"
      ? Math.max(0, totalPendingFromCursor - processedCount)
      : unattemptedInBatch + (hasMoreBeyondBatch ? 1 : 0);
  const hasMore = remainingCount > 0 || hasMoreBeyondBatch || unattemptedInBatch > 0;
  const nextCursorPoolId = hasMore ? (lastProcessedPoolId ?? cursorPoolId ?? null) : null;

  return {
    epochDate,
    results,
    processedCount,
    distributedCount,
    skippedCount,
    errorCount,
    ...(erroredPoolIds.length > 0 ? { erroredPoolIds } : {}),
    totalDistributedMicroUsdc: totalDistributedMicroUsdc.toString(),
    remainingCount,
    hasMore,
    nextCursorPoolId,
    timedOutBudget,
    elapsedMs: Date.now() - startedAt,
  };
}

/**
 * Reconciles `sync_failed` and stale `pending_sync` distributions so user earnings never stay
 * permanently frozen if an RPC hiccup or `TooSoonToDrip` occurred (H-V4-21).
 */
export async function reconcileFailedPoolDistributions(limit = 20): Promise<{
  checked: number;
  retriedSynced: number;
  unlockedOffChain: number;
  stillPending: number;
}> {
  const tenMinutesAgo = new Date(Date.now() - 10 * 60_000);
  const stuck = await prisma.prizePoolDistribution.findMany({
    where: {
      OR: [
        { status: "sync_failed" },
        { status: "pending_sync", createdAt: { lt: tenMinutesAgo } },
      ],
    },
    orderBy: { createdAt: "asc" },
    take: Math.max(1, Math.min(50, limit)),
    include: {
      pool: true,
      earnings: {
        select: {
          id: true,
          userId: true,
          payoutAddress: true,
          amountMicroUsdc: true,
        },
      },
    },
  });

  const operator = loadSolanaOperatorKeypair();
  let retriedSynced = 0;
  let unlockedOffChain = 0;
  let stillPending = 0;

  for (const dist of stuck) {
    const ageMs = Date.now() - dist.createdAt.getTime();
    const solHolders = dist.earnings.filter(
      (e) => e.payoutAddress && isValidSolanaAddress(e.payoutAddress)
    );

    if (
      dist.solanaDripMicroUsdc <= BigInt(0) ||
      solHolders.length === 0 ||
      !isSolanaSplitterOperatorConfigured(operator)
    ) {
      await prisma.prizePoolDistribution.updateMany({
        where: { id: dist.id, status: { in: ["sync_failed", "pending_sync"] } },
        data: { status: "completed" },
      });
      unlockedOffChain += 1;
      continue;
    }

    try {
      const onChain = await fetchOnChainPrizePoolState(
        dist.pool.topicType,
        dist.pool.topicKey,
        operator
      );
      const nowSec = BigInt(Math.floor(Date.now() / 1000));
      const distCreatedSec = BigInt(Math.floor(dist.createdAt.getTime() / 1000));

      // If on-chain already dripped at or after this distribution's creation (and solanaTxSig is set),
      // mark completed without double-dripping.
      if (
        dist.solanaTxSig &&
        onChain?.poolState &&
        onChain.poolState.lastDripTs >= distCreatedSec - BigInt(600)
      ) {
        await prisma.$transaction(async (tx) => {
          await tx.prizePoolDistribution.updateMany({
            where: { id: dist.id, status: { in: ["sync_failed", "pending_sync"] } },
            data: { status: "completed" },
          });
          await tx.prizePoolEarning.updateMany({
            where: {
              distributionId: dist.id,
              userId: { in: solHolders.map((h) => h.userId) },
            },
            data: { settledOnSolanaSplitter: true, payoutChain: "solana" },
          });
        });
        retriedSynced += 1;
        continue;
      }

      const ownerMatches =
        Boolean(onChain?.exists && onChain.poolState) &&
        (!onChain?.operatorAddress ||
          onChain.poolState!.owner === onChain.operatorAddress);
      const cooldownReady =
        Boolean(onChain?.poolState) &&
        (onChain!.poolState!.lastDripTs === BigInt(0) ||
          onChain!.poolState!.lastDripTs + SPLITTER_MIN_DRIP_INTERVAL_SECONDS <= nowSec);
      const effectiveBps =
        onChain?.poolState?.dailyBps || dist.pool.dailyDistributionBps;
      const expectedDrip = onChain
        ? computeExpectedOnChainDrip(
            onChain.reserveVaultBalance,
            effectiveBps,
            solHolders.length
          )
        : BigInt(0);
      const holdersTarget = solHolders.reduce(
        (sum, e) => sum + e.amountMicroUsdc,
        BigInt(0)
      );

      if (ownerMatches && cooldownReady && expectedDrip >= holdersTarget && expectedDrip > BigInt(0)) {
        const res = await syncSolanaMultiSplitterDaily({
          topicType: dist.pool.topicType,
          topicKey: dist.pool.topicKey,
          dailyBps: effectiveBps,
          topShareholders: solHolders.map((h) => ({
            walletAddress: h.payoutAddress as string,
            shares: 1,
          })),
          operator,
        });
        if (res) {
          await prisma.$transaction(async (tx) => {
            await tx.prizePoolDistribution.update({
              where: { id: dist.id },
              data: { solanaTxSig: res.txSig, status: "completed" },
            });
            await tx.prizePoolEarning.updateMany({
              where: {
                distributionId: dist.id,
                userId: { in: solHolders.map((h) => h.userId) },
              },
              data: { settledOnSolanaSplitter: true, payoutChain: "solana" },
            });
          });
          retriedSynced += 1;
          continue;
        }
      }

      // If distribution is >24h old and still cannot sync on-chain (e.g. underfunded reserve or
      // owner mismatch), unlock earnings for off-chain claim instead of freezing indefinitely.
      if (ageMs >= 24 * 60 * 60_000) {
        await prisma.prizePoolDistribution.updateMany({
          where: { id: dist.id, status: { in: ["sync_failed", "pending_sync"] } },
          data: { status: "completed" },
        });
        unlockedOffChain += 1;
      } else {
        stillPending += 1;
      }
    } catch (err) {
      console.error(
        `[prize-pools] reconcileFailedPoolDistributions failed for ${dist.id}:`,
        redactRpcError(err)
      );
      stillPending += 1;
    }
  }

  return {
    checked: stuck.length,
    retriedSynced,
    unlockedOffChain,
    stillPending,
  };
}

/**
 * Reconciles in-flight `UserWithdrawalRequest` (`status: "processing"`) and
 * `PrizePoolEarning` (`status: "claiming"`) rows after uncertain broadcasts (C-V4-01).
 *
 * Refunds strictly after confirming on-chain revert OR confirming Solana non-inclusion
 * (`getSignatureStatus(..., { searchTransactionHistory: true }) === null` AND
 * `blockHeight > lastValidBlockHeight`). Never auto-refunds rows with null `payoutTxHash`.
 */
export async function reconcilePendingWithdrawals(limit = 50): Promise<{
  withdrawalsChecked: number;
  withdrawalsCompleted: number;
  withdrawalsRefunded: number;
  withdrawalsPending: number;
  claimsChecked: number;
  claimsCompleted: number;
  claimsReset: number;
}> {
  const conn = createSolanaConnection("confirmed", 15_000);
  const pendingWithdrawals = await prisma.userWithdrawalRequest.findMany({
    where: { status: "processing" },
    orderBy: { createdAt: "asc" },
    take: Math.max(1, Math.min(100, limit)),
  });

  let cachedSolBlockHeight: number | null = null;
  const getSolFinalizedBlockHeight = async (): Promise<number | null> => {
    if (cachedSolBlockHeight !== null) return cachedSolBlockHeight;
    try {
      cachedSolBlockHeight = await conn.getBlockHeight("finalized");
      return cachedSolBlockHeight;
    } catch {
      return null;
    }
  };

  let withdrawalsCompleted = 0;
  let withdrawalsRefunded = 0;
  let withdrawalsPending = 0;

  for (const w of pendingWithdrawals) {
    const ageMs = Date.now() - w.createdAt.getTime();
    if (!w.payoutTxHash) {
      // Ambiguous transport timeout with no hash — never auto-refund without manual/Privy audit
      if (ageMs >= 10 * 60_000) {
        console.warn(
          `[reconcile] withdrawal ${w.id} (${w.chain}) has been processing for ${Math.round(ageMs / 60_000)}m without payoutTxHash — requires operator check`
        );
      }
      withdrawalsPending += 1;
      continue;
    }

    if (w.chain === "solana") {
      try {
        const statusRes = await conn.getSignatureStatus(w.payoutTxHash, {
          searchTransactionHistory: true,
        });
        const val = statusRes?.value ?? null;
        if (val) {
          if (val.err != null) {
            // Definitively failed on-chain -> safe to refund once
            const didRefund = await prisma.$transaction(async (tx) => {
              const upd = await tx.userWithdrawalRequest.updateMany({
                where: { id: w.id, status: "processing", payoutTxHash: w.payoutTxHash },
                data: { status: "rejected" },
              });
              if (upd.count !== 1) return false;
              await tx.user.update({
                where: { id: w.userId },
                data: { commentEarningsMicroUsdc: { increment: w.amountMicroUsdc } },
              });
              await tx.userWalletLedger.create({
                data: {
                  userId: w.userId,
                  wallet: "comment_earnings",
                  kind: "withdrawal_refunded",
                  amountMicroUsdc: w.amountMicroUsdc,
                  chain: "solana",
                  note: `Refunded after confirmed Solana failure (${w.payoutTxHash?.slice(0, 12)})`,
                },
              });
              return true;
            });
            if (didRefund) withdrawalsRefunded += 1;
          } else if (
            val.confirmationStatus === "confirmed" ||
            val.confirmationStatus === "finalized"
          ) {
            await prisma.userWithdrawalRequest.updateMany({
              where: { id: w.id, status: "processing" },
              data: { status: "completed" },
            });
            withdrawalsCompleted += 1;
          } else {
            withdrawalsPending += 1;
          }
          continue;
        }

        // val === null (not observed on-chain): strictly verify blockHeight > lastValidBlockHeight
        const ledgerRow = await prisma.userWalletLedger.findUnique({
          where: { txHash: w.payoutTxHash },
          select: { note: true },
        });
        const lvbhMatch = ledgerRow?.note?.match(/\(lvbh:(\d+)\)/);
        const lastValidBlockHeight = lvbhMatch ? Number(lvbhMatch[1]) : 0;
        const currentBlockHeight = await getSolFinalizedBlockHeight();

        const confirmedExpired =
          currentBlockHeight !== null &&
          ((lastValidBlockHeight > 0 &&
            currentBlockHeight > lastValidBlockHeight &&
            ageMs >= 120_000) ||
            (lastValidBlockHeight === 0 && ageMs >= 15 * 60_000));

        if (confirmedExpired) {
          // Re-check getSignatureStatus one final time after observing expired blockHeight
          const recheck = await conn.getSignatureStatus(w.payoutTxHash, {
            searchTransactionHistory: true,
          });
          if (!recheck?.value) {
            const didRefund = await prisma.$transaction(async (tx) => {
              const upd = await tx.userWithdrawalRequest.updateMany({
                where: { id: w.id, status: "processing", payoutTxHash: w.payoutTxHash },
                data: { status: "rejected" },
              });
              if (upd.count !== 1) return false;
              await tx.user.update({
                where: { id: w.userId },
                data: { commentEarningsMicroUsdc: { increment: w.amountMicroUsdc } },
              });
              await tx.userWalletLedger.create({
                data: {
                  userId: w.userId,
                  wallet: "comment_earnings",
                  kind: "withdrawal_refunded",
                  amountMicroUsdc: w.amountMicroUsdc,
                  chain: "solana",
                  note: `Refunded after Solana blockhash expiry (${w.payoutTxHash?.slice(0, 12)})`,
                },
              });
              return true;
            });
            if (didRefund) withdrawalsRefunded += 1;
            continue;
          }
        }
        withdrawalsPending += 1;
      } catch (err) {
        console.error(
          `[reconcile] Solana status lookup failed for withdrawal ${w.id}:`,
          redactRpcError(err)
        );
        withdrawalsPending += 1;
      }
    } else if (w.chain === "ethereum") {
      try {
        const rpcUrl = getEvmRpcUrl(ETH_PRIZE_CHAIN_ID);
        const receipt = await jsonRpcPost<{ status?: string; removed?: boolean } | null>(
          rpcUrl,
          "eth_getTransactionReceipt",
          [w.payoutTxHash],
          12_000
        );
        if (receipt && receipt.removed !== true) {
          if (receipt.status === "0x1") {
            await prisma.userWithdrawalRequest.updateMany({
              where: { id: w.id, status: "processing" },
              data: { status: "completed" },
            });
            withdrawalsCompleted += 1;
            continue;
          }
          if (receipt.status === "0x0") {
            const didRefund = await prisma.$transaction(async (tx) => {
              const upd = await tx.userWithdrawalRequest.updateMany({
                where: { id: w.id, status: "processing", payoutTxHash: w.payoutTxHash },
                data: { status: "rejected" },
              });
              if (upd.count !== 1) return false;
              await tx.user.update({
                where: { id: w.userId },
                data: { commentEarningsMicroUsdc: { increment: w.amountMicroUsdc } },
              });
              await tx.userWalletLedger.create({
                data: {
                  userId: w.userId,
                  wallet: "comment_earnings",
                  kind: "withdrawal_refunded",
                  amountMicroUsdc: w.amountMicroUsdc,
                  chain: "ethereum",
                  note: `Refunded after confirmed Ethereum revert (${w.payoutTxHash?.slice(0, 12)})`,
                },
              });
              return true;
            });
            if (didRefund) withdrawalsRefunded += 1;
            continue;
          }
        }
        withdrawalsPending += 1;
      } catch (err) {
        console.error(
          `[reconcile] Ethereum receipt lookup failed for withdrawal ${w.id}:`,
          redactRpcError(err)
        );
        withdrawalsPending += 1;
      }
    }
  }

  // Also reconcile PrizePoolEarning rows stuck in `claiming` with a persisted `claimTxHash`
  const claimingEarnings = await prisma.prizePoolEarning.findMany({
    where: { status: "claiming", claimTxHash: { not: null } },
    orderBy: { createdAt: "asc" },
    take: 100,
    select: {
      id: true,
      payoutChain: true,
      claimTxHash: true,
      createdAt: true,
    },
  });

  const byClaimTx = new Map<
    string,
    { chain: string; ids: string[]; oldestAt: Date }
  >();
  for (const e of claimingEarnings) {
    if (!e.claimTxHash) continue;
    const existing = byClaimTx.get(e.claimTxHash);
    if (existing) {
      existing.ids.push(e.id);
      if (e.createdAt < existing.oldestAt) existing.oldestAt = e.createdAt;
    } else {
      byClaimTx.set(e.claimTxHash, {
        chain: e.payoutChain,
        ids: [e.id],
        oldestAt: e.createdAt,
      });
    }
  }

  let claimsCompleted = 0;
  let claimsReset = 0;
  for (const [txHash, group] of byClaimTx.entries()) {
    const ageMs = Date.now() - group.oldestAt.getTime();
    if (group.chain === "solana") {
      try {
        const statusRes = await conn.getSignatureStatus(txHash, {
          searchTransactionHistory: true,
        });
        const val = statusRes?.value ?? null;
        if (val) {
          if (val.err != null) {
            await prisma.prizePoolEarning.updateMany({
              where: { id: { in: group.ids }, status: "claiming", claimTxHash: txHash },
              data: { status: "accrued", claimTxHash: null },
            });
            claimsReset += group.ids.length;
          } else if (
            val.confirmationStatus === "confirmed" ||
            val.confirmationStatus === "finalized"
          ) {
            await prisma.prizePoolEarning.updateMany({
              where: { id: { in: group.ids }, status: "claiming", claimTxHash: txHash },
              data: { status: "claimed", claimedAt: new Date() },
            });
            claimsCompleted += group.ids.length;
          }
        } else if (ageMs >= 15 * 60_000) {
          const bh = await getSolFinalizedBlockHeight();
          if (bh !== null) {
            const recheck = await conn.getSignatureStatus(txHash, {
              searchTransactionHistory: true,
            });
            if (!recheck?.value) {
              await prisma.prizePoolEarning.updateMany({
                where: { id: { in: group.ids }, status: "claiming", claimTxHash: txHash },
                data: { status: "accrued", claimTxHash: null },
              });
              claimsReset += group.ids.length;
            }
          }
        }
      } catch (err) {
        console.error(
          `[reconcile] Solana claim check failed for ${txHash}:`,
          redactRpcError(err)
        );
      }
    } else if (group.chain === "ethereum") {
      try {
        const rpcUrl = getEvmRpcUrl(ETH_PRIZE_CHAIN_ID);
        const receipt = await jsonRpcPost<{ status?: string; removed?: boolean } | null>(
          rpcUrl,
          "eth_getTransactionReceipt",
          [txHash],
          12_000
        );
        if (receipt && receipt.removed !== true) {
          if (receipt.status === "0x1") {
            await prisma.prizePoolEarning.updateMany({
              where: { id: { in: group.ids }, status: "claiming", claimTxHash: txHash },
              data: { status: "claimed", claimedAt: new Date() },
            });
            claimsCompleted += group.ids.length;
          } else if (receipt.status === "0x0") {
            await prisma.prizePoolEarning.updateMany({
              where: { id: { in: group.ids }, status: "claiming", claimTxHash: txHash },
              data: { status: "accrued", claimTxHash: null },
            });
            claimsReset += group.ids.length;
          }
        }
      } catch (err) {
        console.error(
          `[reconcile] Ethereum claim check failed for ${txHash}:`,
          redactRpcError(err)
        );
      }
    }
  }

  return {
    withdrawalsChecked: pendingWithdrawals.length,
    withdrawalsCompleted,
    withdrawalsRefunded,
    withdrawalsPending,
    claimsChecked: claimingEarnings.length,
    claimsCompleted,
    claimsReset,
  };
}

export function loadSolanaOperatorKeypair(): Keypair | null {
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
  // Prefer Privy Solana Server Wallet (zero raw private keys in env)
  if (getPrivySolanaServerWallet()) {
    return sendSolanaUsdcFromPrivyServerWallet({
      destinationOwner,
      amountMicroUsdc,
    });
  }

  const operator = loadSolanaOperatorKeypair();
  if (!operator) {
    throw new PreBroadcastError(
      "Solana USDC payout wallet is not configured yet (set PRIVY_SOLANA_PRIZE_WALLET_ID or PRIZE_POOL_SOLANA_OPERATOR_KEYPAIR)."
    );
  }
  const connection = createSolanaConnection("confirmed", 20_000);
  const mint = new PublicKey(SOLANA_USDC_MINT);
  const recipient = new PublicKey(destinationOwner);

  const fromAta = getAssociatedTokenAddressSync(mint, operator.publicKey);
  const toAta = getAssociatedTokenAddressSync(mint, recipient, true);

  const tx = new Transaction().add(
    createAssociatedTokenAccountIdempotentInstruction(
      operator.publicKey,
      toAta,
      recipient,
      mint
    ),
    createTransferInstruction(fromAta, toAta, operator.publicKey, amountMicroUsdc)
  );

  await prependPriorityFeeInstructions(tx, {
    rpcUrl: connection.rpcEndpoint,
    feePayer: operator.publicKey,
    computeUnitLimit: 120_000,
  });

  let blockhash: string;
  let lastValidBlockHeight: number;
  try {
    const latest = await connection.getLatestBlockhash("confirmed");
    blockhash = latest.blockhash;
    lastValidBlockHeight = latest.lastValidBlockHeight;
  } catch (err) {
    throw new PreBroadcastError(
      `Failed to fetch Solana blockhash before payout: ${redactRpcError(err)}`,
      err
    );
  }

  tx.feePayer = operator.publicKey;
  tx.recentBlockhash = blockhash;
  tx.sign(operator);

  const rawTx = tx.serialize();
  const precomputedSig =
    tx.signature && tx.signature.length === 64 ? bs58.encode(tx.signature) : null;

  let sig: string;
  try {
    sig = await connection.sendRawTransaction(rawTx, {
      skipPreflight: false,
      preflightCommitment: "confirmed",
    });
  } catch (sendErr) {
    if (sendErr instanceof SendTransactionError) {
      throw new PreBroadcastError(
        `Solana payout rejected before broadcast: ${redactRpcError(sendErr)}`,
        sendErr
      );
    }
    throw new UnconfirmedBroadcastError(
      precomputedSig,
      `Solana payout broadcast timed out or errored: ${redactRpcError(sendErr)}`,
      { chain: "solana", lastValidBlockHeight, cause: sendErr }
    );
  }

  let conf;
  try {
    conf = await connection.confirmTransaction(
      { signature: sig, blockhash, lastValidBlockHeight },
      "confirmed"
    );
  } catch (confirmErr) {
    throw new UnconfirmedBroadcastError(
      sig,
      `Solana payout ${sig} broadcast awaiting confirmation: ${redactRpcError(confirmErr)}`,
      { chain: "solana", lastValidBlockHeight, cause: confirmErr }
    );
  }

  if (conf.value.err) {
    throw new PreBroadcastError(
      `Solana payout failed on-chain (${sig}): ${JSON.stringify(conf.value.err)}`
    );
  }
  return sig;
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

  const minClaimMicro =
    params.chain === "ethereum"
      ? MIN_CLAIM_ETH_MICRO_USDC
      : MIN_CLAIM_SOLANA_MICRO_USDC;

  // Atomically lock accrued earnings so concurrent requests cannot double-spend.
  // M-11: Exclude earnings settled on-chain (`SPLITTER_SETTLED_EARNING_WHERE`) or in-flight
  // (`pending_sync` / `sync_failed`) so late-linked Solana wallets can still claim earlier
  // off-chain earnings while preventing cross-chain double-claims.
  const locked = await prisma.$transaction(async (tx) => {
    const rows = await tx.prizePoolEarning.findMany({
      where: {
        userId: params.userId,
        status: "accrued",
        ...(params.poolId ? { poolId: params.poolId } : {}),
        distribution: { status: { notIn: ["pending_sync", "sync_failed"] } },
        NOT: SPLITTER_SETTLED_EARNING_WHERE,
      },
      select: { id: true, amountMicroUsdc: true, collectedMicroUsdc: true },
    });
    if (rows.length === 0) return { ids: [] as string[], total: BigInt(0) };

    const total = rows.reduce((sum, r) => {
      const rem = r.amountMicroUsdc - (r.collectedMicroUsdc ?? BigInt(0));
      return sum + (rem > BigInt(0) ? rem : BigInt(0));
    }, BigInt(0));
    if (total < minClaimMicro) {
      const minUsd = params.chain === "ethereum" ? "$10.00" : "$1.00";
      throw new Error(
        `Minimum claim on ${params.chain === "ethereum" ? "Ethereum" : "Solana"} is ${minUsd} USDC. Your rewards keep stacking across all days and domains until ready to claim.`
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
      throw new Error("Claim already in progress — please refresh and try again.");
    }
    return { ids, total };
  });

  if (locked.ids.length === 0 || locked.total <= BigInt(0)) {
    throw new Error("No accrued USDC rewards available to claim yet.");
  }

  let txHash: string | null = null;
  try {
    if (params.chain === "solana") {
      txHash = await sendSolanaUsdcPayout(addr, locked.total);
    } else if (getPrivyEthServerWallet()) {
      txHash = await sendEthUsdcFromPrivyServerWallet({
        destinationAddress: addr,
        amountMicroUsdc: locked.total,
        chainId: ETH_PRIZE_CHAIN_ID,
        idempotencyKey: `pool-claim:${params.userId}:${locked.ids[0]}:${locked.ids.length}`,
      });
    } else {
      throw new PreBroadcastError(
        "Privy Ethereum Server Wallet (PRIVY_ETH_PRIZE_WALLET_ID) is not configured yet. Your rewards remain safely accrued — you can switch payout rail to Solana USDC or claim on Ethereum once the Privy ETH Server Wallet is active."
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

    // Record in UserWalletLedger best-effort AFTER marking claimed so a ledger error can never
    // trigger a rollback of already-paid earnings.
    await prisma.userWalletLedger
      .create({
        data: {
          userId: params.userId,
          wallet: "comment_earnings",
          kind: "prize_pool_claim",
          amountMicroUsdc: locked.total,
          chain: params.chain,
          txHash,
          note: `Collected prize pool USDC to ${addr.slice(0, 6)}…${addr.slice(-4)} (${
            params.chain === "ethereum" ? "ETH" : "SOL"
          })`,
        },
      })
      .catch((ledgerErr) => {
        console.error(
          "[prize-pools] wallet ledger write failed after claim:",
          redactRpcError(ledgerErr)
        );
      });

    return {
      claimedMicroUsdc: locked.total,
      earningCount: locked.ids.length,
      chain: params.chain,
      destinationAddress: addr,
      txHash,
    };
  } catch (err) {
    // C-V4-01: NEVER revert `claiming` -> `accrued` after UnconfirmedBroadcastError or
    // ambiguous transport timeouts! Persist `claimTxHash` immediately when known so
    // `reconcilePendingWithdrawals()` finalizes or safely refunds after finality expiry.
    if (err instanceof UnconfirmedBroadcastError) {
      if (err.txHash) {
        await prisma.prizePoolEarning
          .updateMany({
            where: { id: { in: locked.ids }, status: "claiming" },
            data: { claimTxHash: err.txHash },
          })
          .catch((persistErr) => {
            console.error(
              "[prize-pools] failed to persist unconfirmed claimTxHash:",
              redactRpcError(persistErr)
            );
          });
      }
      console.warn(
        "[prize-pools] claim broadcast unconfirmed; keeping status='claiming' for reconciliation",
        {
          userId: params.userId,
          chain: params.chain,
          txHash: err.txHash,
          earningCount: locked.ids.length,
          error: redactRpcError(err),
        }
      );
      throw err;
    }

    // ONLY revert lock to "accrued" on deterministic pre-broadcast errors (or confirmed revert)
    if (!txHash && isDeterministicPreBroadcastError(err)) {
      await prisma.prizePoolEarning.updateMany({
        where: { id: { in: locked.ids }, status: "claiming" },
        data: { status: "accrued" },
      });
    } else {
      console.error(
        "[prize-pools] CRITICAL: non-deterministic or post-broadcast claim error; keeping status='claiming' to prevent double-claim",
        { userId: params.userId, txHash, earningIds: locked.ids, error: redactRpcError(err) }
      );
    }

    const rawMsg = redactRpcError(err);
    const lower = rawMsg.toLowerCase();
    const isLiquidityErr =
      lower.includes("exceeds balance") ||
      lower.includes("insufficient funds") ||
      lower.includes("insufficient lamports") ||
      lower.includes("custom program error: 0x1") ||
      lower.includes("attempt to debit an account") ||
      lower.includes("could not find account");

    if (isLiquidityErr) {
      const otherChain = params.chain === "ethereum" ? "Solana" : "Ethereum";
      const curChain = params.chain === "ethereum" ? "Ethereum" : "Solana";
      throw new Error(
        `The ${curChain} USDC prize reserve currently does not have enough liquid USDC to cover this claim. Your rewards remain safely accrued — please switch your payout rail to ${otherChain} USDC or try again once the ${curChain} reserve is rebalanced.`
      );
    }

    throw new Error(rawMsg);
  }
}

/**
 * Collects all non-splitter accrued USDC rewards into the user's withdrawable
 * `commentEarningsMicroUsdc` wallet bucket (zero gas; user withdraws whenever >= $1 SOL / $10 ETH).
 * Excludes earnings already dripped into an on-chain Solana Multi-Splitter PDA vault so
 * those remain claimable trustlessly via `withdraw_usdc` with zero double-claim risk.
 */
export async function collectUserRewardsToWallet(params: {
  userId: string;
  poolId?: string;
}): Promise<{
  collectedMicroUsdc: bigint;
  earningCount: number;
  commentEarningsMicroUsdc: bigint;
}> {
  return prisma.$transaction(async (tx) => {
    const rows = await tx.prizePoolEarning.findMany({
      where: {
        userId: params.userId,
        status: "accrued",
        ...(params.poolId ? { poolId: params.poolId } : {}),
        distribution: { status: { notIn: ["pending_sync", "sync_failed"] } },
        NOT: SPLITTER_SETTLED_EARNING_WHERE,
      },
      select: { id: true, amountMicroUsdc: true, collectedMicroUsdc: true },
    });

    if (rows.length === 0) {
      throw new Error("No accrued off-chain USDC rewards available to collect yet.");
    }

    const total = rows.reduce((sum, r) => {
      const rem = r.amountMicroUsdc - (r.collectedMicroUsdc ?? BigInt(0));
      return sum + (rem > BigInt(0) ? rem : BigInt(0));
    }, BigInt(0));
    if (total <= BigInt(0)) {
      throw new Error("No accrued off-chain USDC rewards available to collect yet.");
    }

    const ids = rows.map((r) => r.id);
    const updated = await tx.prizePoolEarning.updateMany({
      where: { id: { in: ids }, status: "accrued" },
      data: {
        status: "claimed",
        claimedAt: new Date(),
      },
    });
    if (updated.count !== ids.length) {
      throw new Error("Rewards already collected — please refresh.");
    }

    const nextUser = await tx.user.update({
      where: { id: params.userId },
      data: { commentEarningsMicroUsdc: { increment: total } },
      select: { commentEarningsMicroUsdc: true },
    });

    await tx.userWalletLedger.create({
      data: {
        userId: params.userId,
        wallet: "comment_earnings",
        kind: "prize_pool_claim",
        amountMicroUsdc: total,
        note: `Collected ${ids.length} daily prize pool ${ids.length === 1 ? "reward" : "rewards"} into Comment Earnings`,
      },
    });

    return {
      collectedMicroUsdc: total,
      earningCount: ids.length,
      commentEarningsMicroUsdc: nextUser.commentEarningsMicroUsdc,
    };
  });
}

/**
 * Best-effort forwards newly donated Solana USDC into a pool's on-chain Multi-Splitter
 * `reserve_vault` PDA so daily `drip_daily` payouts are 100% trustless on-chain.
 */
export async function forwardSolanaPoolContributionToVault(params: {
  topicType: PrizePoolTopicType;
  topicKey: string;
  amountMicroUsdc: bigint;
}): Promise<{ txSig: string; splitterPda: string; reserveVaultAta: string } | null> {
  if (params.amountMicroUsdc <= BigInt(0)) return null;
  try {
    const forwarded = await depositUsdcToSolanaMultiSplitterPool({
      topicType: params.topicType,
      topicKey: params.topicKey,
      dailyBps: DEFAULT_DAILY_DISTRIBUTION_BPS,
      amountMicroUsdc: params.amountMicroUsdc,
      operator: loadSolanaOperatorKeypair(),
    });
    if (forwarded) {
      await prisma.prizePool.updateMany({
        where: {
          topicType: params.topicType,
          topicKey: normalizeTopicKey(params.topicType, params.topicKey),
        },
        data: {
          solanaSplitterPda: forwarded.splitterPda,
          solanaReserveAddress: forwarded.reserveAuthorityPda,
        },
      });
      return {
        txSig: forwarded.txSig,
        splitterPda: forwarded.splitterPda,
        reserveVaultAta: forwarded.reserveVaultAta,
      };
    }
  } catch (err) {
    console.error(
      `[prize-pools] on-chain vault forward failed for ${params.topicType}:${params.topicKey}:`,
      redactRpcError(err)
    );
  }
  return null;
}
