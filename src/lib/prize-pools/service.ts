import { Prisma } from "@prisma/client";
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
import { filterPrizePoolEligibleUserIds } from "@/lib/poh/human-verification";
import { anchorDailyTallyReceipt } from "@/lib/protocol/committer";
import {
  buildPoolTallyWitness,
  isRisc0ProverConfigured,
  proveDailyTallyViaRailway,
} from "@/lib/protocol/risc0-prover";
import { verifyPrivyUserOwnsSolanaWallet } from "@/lib/privy";
import { getSolanaRpcUrl } from "@/lib/solana-json-rpc";
import {
  DOMAIN_MINT_TREASURY_BPS,
  MIN_DOMAIN_MINT_MICRO_USDC,
  splitDomainMintUsdc,
} from "@/lib/domain-mint-payment";
import {
  getPrivyEthServerWallet,
  getPrivySolanaServerWallet,
  sendEthUsdcFromPrivyServerWallet,
  sendSolanaUsdcFromPrivyServerWallet,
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
} from "./verify-usdc";
import { computeTopNPoolSplit, getTopCommentersForPool } from "./ranking";
import {
  computeExpectedOnChainDrip,
  depositUsdcToSolanaMultiSplitterPool,
  getSolanaPoolReserveVaultBalance,
  initializeSolanaMultiSplitterPool,
  isSolanaSplitterOperatorConfigured,
  syncSolanaMultiSplitterDaily,
  syncSolanaMultiSplitterFromSnapshot,
  type SnapshotWinnerProofArg,
} from "./multisplitter-sync";

/**
 * Prisma `where` filter matching `PrizePoolEarning` rows settled on-chain inside a Solana
 * Multi-Splitter PDA vault (M-11). Uses the immutable `settledOnSolanaSplitter` flag on new rows,
 * with a safe legacy fallback for pre-migration rows where `payoutAddress` was already recorded
 * as a Solana wallet at distribution time (so late-linked wallets are never locked out!).
 */
export const SPLITTER_SETTLED_EARNING_WHERE: Prisma.PrizePoolEarningWhereInput = {
  OR: [
    { settledOnSolanaSplitter: true },
    {
      settledOnSolanaSplitter: false,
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
      err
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

  const mapVerifyFailure = (error: string): VerifiedDomainMintUsdc => {
    const lower = error.toLowerCase();
    const isPending =
      lower.includes("not found yet") ||
      lower.includes("confirmation") ||
      lower.includes("rpc lookup failed");
    return {
      ok: false,
      code: isPending ? "not_confirmed" : "mismatch",
      error,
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
        return mapVerifyFailure(reserveVerified.error);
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
    if (!verified.ok) return mapVerifyFailure(verified.error);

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
  if (!verified.ok) return mapVerifyFailure(verified.error);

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
  const domainSeedTxKey = `${params.txHash}:domain-seed`;
  const existingDomainSeed = await prisma.prizePoolDonation.findUnique({
    where: { txHash: domainSeedTxKey },
    select: { id: true },
  });
  if (!existingDomainSeed && params.poolSeedMicroUsdc > BigInt(0)) {
    await recordVerifiedDonation({
      topicType: "domain",
      topicKey: params.hostname,
      label: params.hostname,
      chain: params.chain,
      txHash: domainSeedTxKey,
      donorAddress: params.donorAddress,
      amountMicroUsdc: params.poolSeedMicroUsdc,
      userId: params.userId ?? null,
      isDomainSeed: true,
    });
  }

  // Record 3.5% protocol fee in the immutable ProtocolRevenueEvent ledger
  const revenueWalletAddress =
    params.chain === "solana" ? getSolanaFeeAddress() : getEthFeeAddress();
  const reserveWalletAddress =
    params.chain === "solana"
      ? getSolanaPrizeTreasuryAddress()
      : getEthPrizeTreasuryAddress();

  let settledOnChain = Boolean(params.feeSettledOnChain);
  let settlementTxHash: string | null = settledOnChain ? params.txHash : null;

  const existingRev = await prisma.protocolRevenueEvent.findUnique({
    where: { txHash: params.txHash },
    select: { id: true, settledOnChain: true, settlementTxHash: true },
  });

  if (!existingRev && params.protocolFeeMicroUsdc > BigInt(0)) {
    // If the fee landed in the Prize Reserve Server Wallet (e.g. Ethereum single-leg mint or manual Solana tx)
    // and exceeds dust gas threshold, best-effort sweep it directly to the Revenue Privy Server Wallet.
    if (
      !settledOnChain &&
      revenueWalletAddress.toLowerCase() !== reserveWalletAddress.toLowerCase()
    ) {
      try {
        if (
          params.chain === "solana" &&
          params.protocolFeeMicroUsdc >= BigInt(100_000) &&
          getPrivySolanaServerWallet()
        ) {
          settlementTxHash = await sendSolanaUsdcFromPrivyServerWallet({
            destinationOwner: revenueWalletAddress,
            amountMicroUsdc: params.protocolFeeMicroUsdc,
          });
          settledOnChain = true;
        } else if (
          params.chain === "ethereum" &&
          params.protocolFeeMicroUsdc >= BigInt(3_000_000) &&
          getPrivyEthServerWallet()
        ) {
          settlementTxHash = await sendEthUsdcFromPrivyServerWallet({
            destinationAddress: revenueWalletAddress,
            amountMicroUsdc: params.protocolFeeMicroUsdc,
            chainId: ETH_PRIZE_CHAIN_ID,
          });
          settledOnChain = true;
        }
      } catch (sweepErr) {
        console.error(
          `[prize-pools] revenue sweep deferred for ${params.hostname} (${params.chain}):`,
          sweepErr
        );
      }
    }

    await prisma.protocolRevenueEvent.create({
      data: {
        source: "domain_mint",
        chain: params.chain,
        topicType: "domain",
        topicKey: params.hostname,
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
        settlementTxHash,
      },
    });
  }

  // Forward 96.5% Solana USDC intake directly into this domain's unique trustless Multi-Splitter
  // `reserve_vault` PDA (atomically initializing the pool PDA + depositing USDC in 1 Solana tx).
  let vaultForwardTxSig: string | null = null;
  let vaultSplitterPda: string | null = null;
  let vaultReserveAta: string | null = null;

  if (
    !existingDomainSeed &&
    params.chain === "solana" &&
    params.poolSeedMicroUsdc > BigInt(0)
  ) {
    try {
      const forwarded = await depositUsdcToSolanaMultiSplitterPool({
        topicType: "domain",
        topicKey: params.hostname,
        dailyBps: DEFAULT_DAILY_DISTRIBUTION_BPS,
        amountMicroUsdc: params.poolSeedMicroUsdc,
        operator: loadSolanaOperatorKeypair(),
      });
      if (forwarded) {
        vaultForwardTxSig = forwarded.txSig;
        vaultSplitterPda = forwarded.splitterPda;
        vaultReserveAta = forwarded.reserveVaultAta;
        await prisma.prizePool.updateMany({
          where: { topicType: "domain", topicKey: params.hostname.toLowerCase() },
          data: {
            solanaSplitterPda: forwarded.splitterPda,
            solanaReserveAddress: forwarded.reserveAuthorityPda,
          },
        });
      }
    } catch (forwardErr) {
      console.error(
        `[prize-pools] on-chain vault forward failed for ${params.hostname}:`,
        forwardErr
      );
    }
  }

  return {
    chain: params.chain,
    poolSeedMicroUsdc: params.poolSeedMicroUsdc.toString(),
    protocolFeeMicroUsdc: params.protocolFeeMicroUsdc.toString(),
    revenueWalletAddress,
    revenueSettledOnChain: existingRev?.settledOnChain ?? settledOnChain,
    vaultForwardTxSig,
    vaultSplitterPda,
    vaultReserveAta,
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
  isDomainSeed?: boolean;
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
  // users with < 100 total comments OR active Humanity Protocol / Gitcoin Passport stay eligible.
  const [eligibleUserIds, epochSnapshot] = await Promise.all([
    filterPrizePoolEligibleUserIds(candidates.map((c) => c.userId)),
    prisma.reputationSnapshot
      .findUnique({
        where: { epochDate },
        select: {
          id: true,
          epochYyyymmdd: true,
          reputationRoot: true,
          manifestCidHash: true,
          leafCount: true,
        },
      })
      .catch(() => null),
  ]);

  // Cross-verify candidate wallets against the anchored epoch ReputationSnapshot (when present)
  // so cross-site PoH eligibility and Merkle proofs are bound directly to the daily distribution.
  type SnapshotProofRow = {
    walletAddress: string;
    pohEligible: boolean;
    leafHex: string;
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
      const onChainReserveBal = await getSolanaPoolReserveVaultBalance(
        pool.topicType,
        pool.topicKey
      );
      const expectedForAll = computeExpectedOnChainDrip(
        onChainReserveBal,
        pool.dailyDistributionBps,
        solAllocations.length
      );
      const expectedForHolders = computeExpectedOnChainDrip(
        onChainReserveBal,
        pool.dailyDistributionBps,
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
    } catch (reserveErr) {
      console.warn(
        `[prize-pools] Solana reserve vault check failed for ${pool.topicType}:${pool.topicKey}; falling back off-chain:`,
        reserveErr instanceof Error ? reserveErr.message : String(reserveErr)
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
          const proofArr = Array.isArray(snapEntry.merkleProof)
            ? snapEntry.merkleProof.filter((x): x is string => typeof x === "string")
            : null;
          if (!proofArr) continue;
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
          if (snapRes) {
            skipLegacyFallback = true;
            solanaSplitterPda = snapRes.splitterPda;
            syncedUserIds = proofUserIds;
            settledOnChain = true;
            if (!snapRes.alreadyDripped) {
              solanaOnChainTxSig = snapRes.txSig;
            }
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
      console.error("[prize-pools] on-chain Solana splitter sync error:", err);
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
      console.error("[prize-pools] post-sync distribution DB update failed:", finalizeErr);
    }
  }

  // Step 3 (best-effort post-commit): Pin & anchor auditable daily Top-30 tally receipt
  // (IPFS + optional RISC Zero receipt + Solana Memo v2) and attach pointers to primaryDist.
  try {
    const [commentBatches, actionBatches] = await Promise.all([
      prisma.protocolBatch.findMany({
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
      prisma.protocolActionBatch.findMany({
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
          const proven = await proveDailyTallyViaRailway(witness);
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
        console.error("[prize-pools] Railway RISC Zero proof skipped:", zkErr);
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
    console.error("[prize-pools] daily tally receipt anchor error:", err);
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
  // Prefer Privy Solana Server Wallet (zero raw private keys in env)
  if (getPrivySolanaServerWallet()) {
    return sendSolanaUsdcFromPrivyServerWallet({
      destinationOwner,
      amountMicroUsdc,
    });
  }

  const operator = loadSolanaOperatorKeypair();
  if (!operator) {
    throw new Error(
      "Solana USDC payout wallet is not configured yet (set PRIVY_SOLANA_PRIZE_WALLET_ID or PRIZE_POOL_SOLANA_OPERATOR_KEYPAIR)."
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
      });
    } else {
      throw new Error(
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
        console.error("[prize-pools] wallet ledger write failed after claim:", ledgerErr);
      });

    return {
      claimedMicroUsdc: locked.total,
      earningCount: locked.ids.length,
      chain: params.chain,
      destinationAddress: addr,
      txHash,
    };
  } catch (err) {
    // Only release lock if the on-chain payout did NOT succeed; never revert to "accrued"
    // after a txHash was broadcast or a user could double-claim on-chain.
    if (!txHash) {
      await prisma.prizePoolEarning.updateMany({
        where: { id: { in: locked.ids }, status: "claiming" },
        data: { status: "accrued" },
      });
    } else {
      console.error(
        "[prize-pools] CRITICAL: on-chain payout succeeded but post-payout DB update failed; keeping status='claiming' to prevent double-claim",
        { userId: params.userId, txHash, earningIds: locked.ids, err }
      );
    }

    const rawMsg = err instanceof Error ? err.message : String(err);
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

    throw err;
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
      err
    );
  }
  return null;
}
