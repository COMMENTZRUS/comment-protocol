import { txChainVm } from "@/lib/evm-chains";
import type { FetchedTxDetail } from "@/lib/eth-json-rpc";
import { fetchTransactionDetail as fetchEvmTransactionDetail } from "@/lib/eth-json-rpc";
import { fetchSolanaTransactionDetail } from "@/lib/solana-json-rpc";

export type { FetchedTxDetail } from "@/lib/eth-json-rpc";

export async function fetchTxDetail(
  chainId: number,
  txId: string
): Promise<FetchedTxDetail | null> {
  const vm = txChainVm(chainId);
  if (vm === "solana") {
    return fetchSolanaTransactionDetail(chainId, txId);
  }
  if (vm === "evm") {
    return fetchEvmTransactionDetail(chainId, txId);
  }
  return null;
}
