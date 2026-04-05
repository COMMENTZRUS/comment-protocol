/** Curated EVM chains with default public RPCs (JSON-RPC). Override per chain via env `CHAIN_RPC_<chainId>`. */

export const EVM_CHAIN_OPTIONS = [
  { chainId: 1, name: "Ethereum", explorer: "https://etherscan.io" },
  { chainId: 8453, name: "Base", explorer: "https://basescan.org" },
  { chainId: 42161, name: "Arbitrum One", explorer: "https://arbiscan.io" },
  { chainId: 137, name: "Polygon", explorer: "https://polygonscan.com" },
  { chainId: 10, name: "Optimism", explorer: "https://optimistic.etherscan.io" },
] as const;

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
  const row = EVM_CHAIN_OPTIONS.find((c) => c.chainId === chainId);
  if (!row) return null;
  return `${row.explorer}/tx/${txHash}`;
}

export function isSupportedChainId(id: number): boolean {
  return EVM_CHAIN_OPTIONS.some((c) => c.chainId === id);
}
