import { getEvmRpcUrl } from "@/lib/evm-chains";

type JsonRpcResponse<T> = { result?: T; error?: { message: string; code?: number } };

async function rpc<T>(chainId: number, method: string, params: unknown[]): Promise<T> {
  const url = getEvmRpcUrl(chainId);
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    cache: "no-store",
    signal: AbortSignal.timeout(8_000),
  });
  if (!res.ok) {
    throw new Error(`RPC HTTP ${res.status}`);
  }
  const j = (await res.json()) as JsonRpcResponse<T>;
  if (j.error) {
    throw new Error(j.error.message ?? "RPC error");
  }
  return j.result as T;
}

type TxObj = {
  hash?: string;
  from?: string;
  to?: string | null;
  value?: string;
  blockNumber?: string | null;
  input?: string;
};

type ReceiptObj = {
  status?: string;
  gasUsed?: string;
  blockNumber?: string;
};

export type FetchedTxDetail = {
  chainId: number;
  hash: string;
  from: string;
  to: string | null;
  valueWeiHex: string;
  valueLabel: string;
  blockNumber: number | null;
  status: "success" | "failed" | "pending" | "unknown";
  gasUsed: string | null;
  isContractCreation: boolean;
};

function hexToNumber(hex: string | null | undefined): number | null {
  if (hex == null || hex === "") return null;
  return Number.parseInt(hex, 16);
}

function formatWeiLabel(hex: string): string {
  const trimmed = (hex || "0x0").trim();
  if (!/^0x[0-9a-fA-F]+$/.test(trimmed)) return "0";
  let w: bigint;
  try {
    w = BigInt(trimmed);
  } catch {
    return "0";
  }
  if (w === BigInt(0)) return "0";
  const asEth = Number(w) / 1e18;
  if (Number.isFinite(asEth) && asEth >= 1e-6) {
    return `${asEth < 0.0001 ? asEth.toExponential(2) : asEth.toFixed(6)} ETH`;
  }
  const gwei = Number(w) / 1e9;
  return `${gwei.toFixed(2)} gwei`;
}

export async function fetchTransactionDetail(
  chainId: number,
  txHash: string
): Promise<FetchedTxDetail | null> {
  const tx = await rpc<TxObj | null>(chainId, "eth_getTransactionByHash", [txHash]);
  if (!tx || !tx.hash) return null;

  let receipt: ReceiptObj | null = null;
  try {
    receipt = await rpc<ReceiptObj | null>(
      chainId,
      "eth_getTransactionReceipt",
      [txHash]
    );
  } catch {
    receipt = null;
  }

  const blockHex = tx.blockNumber ?? receipt?.blockNumber ?? null;
  const blockNumber = blockHex ? hexToNumber(blockHex) : null;

  let status: FetchedTxDetail["status"] = "unknown";
  if (!tx.blockNumber) {
    status = "pending";
  } else if (receipt?.status != null) {
    status = receipt.status === "0x1" ? "success" : "failed";
  }

  const valueHex = tx.value ?? "0x0";
  const to = tx.to ?? null;
  const isContractCreation = !to && (tx.input?.length ?? 0) > 2;

  return {
    chainId,
    hash: tx.hash,
    from: tx.from ?? "",
    to,
    valueWeiHex: valueHex,
    valueLabel: formatWeiLabel(valueHex),
    blockNumber,
    status,
    gasUsed: receipt?.gasUsed ? hexToNumber(receipt.gasUsed)?.toString() ?? null : null,
    isContractCreation,
  };
}
