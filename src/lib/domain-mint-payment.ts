/**
 * Domain Prize Pool Opening Mint Configuration (Custom USDC amount, default 100 USDC — Solana OR Ethereum)
 * - 96.5% immediately seeds the new domain's prize pool splitter
 * - 3.5% routed to the dedicated Protocol Revenue Privy Server Wallet and recorded as revenue
 */

export const DOMAIN_MINT_USDC = 100;
export const DOMAIN_MINT_MICRO_USDC = BigInt(100_000_000); // Default $100.00 USDC (6 decimals)
export const MIN_DOMAIN_MINT_USDC = 0.01;
export const MIN_DOMAIN_MINT_MICRO_USDC = BigInt(10_000); // Minimum $0.01 USDC (6 decimals)

/** 96.5% -> New Domain Prize Pool Seed | 3.5% -> Protocol Revenue */
export const DOMAIN_MINT_POOL_SEED_BPS = 9650;
export const DOMAIN_MINT_TREASURY_BPS = 350;

export const DOMAIN_MINT_POOL_SEED_MICRO_USDC = BigInt(96_500_000); // $96.50 USDC (default 96.5%)
export const DOMAIN_MINT_FEE_MICRO_USDC = BigInt(3_500_000); // $3.50 USDC (default 3.5%)

/** Default Solana prize reserve owner when NEXT_PUBLIC_SOLANA_PRIZE_TREASURY_ADDRESS is unset. */
export const DOMAIN_MINT_RECIPIENT = "4gABtW8PD8chWvGgW32KxHMPF3L4rv2qqSRUFY96XSet";

/** Computes exact 96.5% pool seed / 3.5% protocol revenue split for any verified USDC mint deposit. */
export function splitDomainMintUsdc(totalAmountMicroUsdc: bigint): {
  poolSeedMicroUsdc: bigint;
  protocolFeeMicroUsdc: bigint;
} {
  const poolSeedMicroUsdc =
    (totalAmountMicroUsdc * BigInt(DOMAIN_MINT_POOL_SEED_BPS)) / BigInt(10000);
  const protocolFeeMicroUsdc = totalAmountMicroUsdc - poolSeedMicroUsdc;
  return { poolSeedMicroUsdc, protocolFeeMicroUsdc };
}
