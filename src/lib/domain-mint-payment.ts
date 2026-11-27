/**
 * Domain Prize Pool Opening Mint Configuration (Custom USDC amount, default 100 USDC — Solana OR Ethereum)
 * - 97.3% immediately seeds the new domain's prize pool splitter
 * - 2.7% retained as Comment Protocol fee
 */

export const DOMAIN_MINT_USDC = 100;
export const DOMAIN_MINT_MICRO_USDC = BigInt(100_000_000); // Default $100.00 USDC (6 decimals)
export const MIN_DOMAIN_MINT_USDC = 0.01;
export const MIN_DOMAIN_MINT_MICRO_USDC = BigInt(10_000); // Minimum $0.01 USDC (6 decimals)

/** 97.3% -> New Domain Prize Pool Seed | 2.7% -> Protocol Fee */
export const DOMAIN_MINT_POOL_SEED_BPS = 9730;
export const DOMAIN_MINT_TREASURY_BPS = 270;

export const DOMAIN_MINT_POOL_SEED_MICRO_USDC = BigInt(97_300_000); // $97.30 USDC (default 97.3%)
export const DOMAIN_MINT_FEE_MICRO_USDC = BigInt(2_700_000); // $2.70 USDC (default 2.7%)

/** Default Solana treasury owner when NEXT_PUBLIC_SOLANA_PRIZE_TREASURY_ADDRESS is unset. */
export const DOMAIN_MINT_RECIPIENT = "6ZcvTkx4n2VKr24ce2AnKpo55iXKNudRdyLYwkZEVDEh";

/** Computes exact 97.3% pool seed / 2.7% protocol fee split for any verified USDC mint deposit. */
export function splitDomainMintUsdc(totalAmountMicroUsdc: bigint): {
  poolSeedMicroUsdc: bigint;
  protocolFeeMicroUsdc: bigint;
} {
  const poolSeedMicroUsdc =
    (totalAmountMicroUsdc * BigInt(DOMAIN_MINT_POOL_SEED_BPS)) / BigInt(10000);
  const protocolFeeMicroUsdc = totalAmountMicroUsdc - poolSeedMicroUsdc;
  return { poolSeedMicroUsdc, protocolFeeMicroUsdc };
}
