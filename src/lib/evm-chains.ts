/** Curated EVM chains with default public RPCs (JSON-RPC). Override per chain via env `CHAIN_RPC_<chainId>`. */

export const EVM_CHAIN_OPTIONS = [
  { chainId: 1, name: "Ethereum", explorer: "https://etherscan.io" },
  { chainId: 8453, name: "Base", explorer: "https://basescan.org" },
  { chainId: 42161, name: "Arbitrum One", explorer: "https://arbiscan.io" },
  { chainId: 137, name: "Polygon", explorer: "https://polygonscan.com" },
  { chainId: 10, name: "Optimism", explorer: "https://optimistic.etherscan.io" },
] as const;

/**
 * Internal id for Solana mainnet in `ChainTransaction` (not an EVM chain id).
 * RPC: `SOLANA_RPC_URL` or `CHAIN_RPC_900000`.
 */
export const SOLANA_MAINNET_CHAIN_ID = 900_000;

export type TxChainVm = "evm" | "solana";

export const TX_CHAIN_OPTIONS = [
  ...EVM_CHAIN_OPTIONS.map((c) => ({
    chainId: c.chainId,
    name: c.name,
    explorer: c.explorer,
    vm: "evm" as const,
  })),
  {
    chainId: SOLANA_MAINNET_CHAIN_ID,
    name: "Solana",
    explorer: "https://solscan.io",
    vm: "solana" as const,
  },
] as const;

export function txChainVm(chainId: number): TxChainVm | null {
  const row = TX_CHAIN_OPTIONS.find((c) => c.chainId === chainId);
  return row ? row.vm : null;
}

export function isSupportedTxChainId(id: number): boolean {
  return TX_CHAIN_OPTIONS.some((c) => c.chainId === id);
}

const DEFAULT_RPC: Record<number, string> = {
  1: "https://ethereum.publicnode.com",
  8453: "https://base.publicnode.com",
  42161: "https://arbitrum-one.publicnode.com",
  137: "https://polygon-bor.publicnode.com",
  10: "https://optimism.publicnode.com",
};

export function getEvmRpcUrl(chainId: number): string {
  const envKey = `CHAIN_RPC_${chainId}`;
  const fromEnv = process.env[envKey]?.trim();
  if (fromEnv) return fromEnv;
  const d = DEFAULT_RPC[chainId];
  if (!d) {
    throw new Error(`Unsupported chainId ${chainId} (set CHAIN_RPC_${chainId})`);
  }
  return d;
}

export function explorerTxUrl(chainId: number, txHash: string): string | null {
  const row = TX_CHAIN_OPTIONS.find((c) => c.chainId === chainId);
  if (!row) return null;
  return `${row.explorer}/tx/${txHash}`;
}

/** @deprecated Use isSupportedTxChainId for /txs (includes Solana). */
export function isSupportedChainId(id: number): boolean {
  return EVM_CHAIN_OPTIONS.some((c) => c.chainId === id);
}

/**
 * Strictly parses a chainId string/number (rejecting trailing junk like `"1abc"`)
 * and validates it against supported transaction chains (`TX_CHAIN_OPTIONS`,
 * including EVM chains and Solana mainnet).
 */
export function parseSupportedChainId(
  raw: string | number | null | undefined
): number | null {
  if (raw == null) return null;
  let n: number;
  if (typeof raw === "number") {
    if (!Number.isInteger(raw)) return null;
    n = raw;
  } else {
    const trimmed = raw.trim();
    if (trimmed.length === 0 || trimmed.length > 20 || !/^\d+$/.test(trimmed)) {
      return null;
    }
    n = Number(trimmed);
  }
  if (!Number.isSafeInteger(n) || !isSupportedTxChainId(n)) return null;
  return n;
}
