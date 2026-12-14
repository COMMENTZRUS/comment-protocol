import { isValidEthAddress } from "@/lib/format";

/**
 * Pure, client-safe wallet helpers for ERC-20 USDC transfers and injected
 * browser wallet providers (MetaMask/EVM and Phantom/Solflare/Solana).
 *
 * NOTE: Keep this module free of Node built-ins, Prisma, and `@solana/web3.js`.
 */

const ERC20_TRANSFER_SELECTOR = "a9059cbb";

/**
 * Encodes an ERC-20 `transfer(address,uint256)` calldata payload (`0xa9059cbb...`).
 * Validates the recipient address and ensures `amountMicro > 0` before encoding.
 */
export function encodeErc20Transfer(
  toAddress: string,
  amountMicro: bigint
): `0x${string}` {
  const cleanAddr = toAddress.trim().toLowerCase();
  if (!isValidEthAddress(cleanAddr)) {
    throw new Error("Invalid Ethereum destination address.");
  }
  if (amountMicro <= BigInt(0)) {
    throw new Error("ERC-20 transfer amount must be greater than zero.");
  }
  const amtHex = amountMicro.toString(16);
  if (amtHex.length > 64) {
    throw new Error("ERC-20 transfer amount exceeds uint256 range.");
  }
  const toPadded = cleanAddr.slice(2).padStart(64, "0");
  const amtPadded = amtHex.padStart(64, "0");
  return `0x${ERC20_TRANSFER_SELECTOR}${toPadded}${amtPadded}` as `0x${string}`;
}

export type InjectedEvmProvider = {
  request: (args: { method: string; params?: unknown[] }) => Promise<unknown>;
};

export function getInjectedEvmProvider(): InjectedEvmProvider | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as { ethereum?: InjectedEvmProvider };
  return w.ethereum ?? null;
}

function normalizeEvmChainHex(raw: unknown): string | null {
  if (typeof raw === "number") {
    if (!Number.isInteger(raw) || raw <= 0) return null;
    return `0x${raw.toString(16)}`;
  }
  if (typeof raw === "string") {
    const s = raw.trim().toLowerCase();
    if (/^0x[0-9a-f]+$/.test(s)) {
      try {
        return `0x${BigInt(s).toString(16)}`;
      } catch {
        return null;
      }
    }
    if (/^\d+$/.test(s)) {
      try {
        return `0x${BigInt(s).toString(16)}`;
      } catch {
        return null;
      }
    }
  }
  return null;
}

/**
 * Ensures the injected EVM wallet is on `targetChainId` (switching and strictly
 * re-verifying `eth_chainId` before sending) and submits `eth_sendTransaction`.
 */
export async function ensureEvmChainAndSend(
  provider: InjectedEvmProvider,
  params: {
    targetChainId: number;
    from: string;
    to: string;
    data: string;
  }
): Promise<string> {
  if (!Number.isInteger(params.targetChainId) || params.targetChainId <= 0) {
    throw new Error("Invalid target Ethereum chain ID.");
  }
  const targetChainHex = `0x${params.targetChainId.toString(16)}`;

  const currentRaw = await provider.request({ method: "eth_chainId" });
  const currentHex = normalizeEvmChainHex(currentRaw);

  if (currentHex !== targetChainHex) {
    try {
      await provider.request({
        method: "wallet_switchEthereumChain",
        params: [{ chainId: targetChainHex }],
      });
    } catch {
      throw new Error(
        `Please switch your Ethereum wallet to chain ${targetChainHex} (chainId ${params.targetChainId}) before sending.`
      );
    }

    const verifiedRaw = await provider.request({ method: "eth_chainId" });
    const verifiedHex = normalizeEvmChainHex(verifiedRaw);
    if (verifiedHex !== targetChainHex) {
      throw new Error(
        `Wallet did not switch to required Ethereum chain ${targetChainHex} (chainId ${params.targetChainId}). Transaction aborted.`
      );
    }
  }

  const txHash = await provider.request({
    method: "eth_sendTransaction",
    params: [
      {
        from: params.from,
        to: params.to,
        data: params.data,
        value: "0x0",
      },
    ],
  });

  if (typeof txHash !== "string" || txHash.trim().length === 0) {
    throw new Error("Ethereum wallet did not return a transaction hash.");
  }
  return txHash;
}

export type InjectedSolanaPublicKey = {
  toBase58(): string;
  toString(): string;
  toBytes?: () => Uint8Array;
};

export type InjectedSolanaProvider = {
  isPhantom?: boolean;
  publicKey?: InjectedSolanaPublicKey;
  connect: () => Promise<{ publicKey?: InjectedSolanaPublicKey }>;
  signAndSendTransaction: (
    tx: unknown
  ) => Promise<{ signature: string } | string>;
};

export function getInjectedSolanaProvider(): InjectedSolanaProvider | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as {
    phantom?: { solana?: InjectedSolanaProvider };
    solana?: InjectedSolanaProvider;
    solflare?: InjectedSolanaProvider;
  };
  return w.phantom?.solana ?? w.solana ?? w.solflare ?? null;
}
