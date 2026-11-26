"use client";

import {
  PrivyProvider,
  usePrivy,
  useSendTransaction,
  useSolanaWallets,
  useWallets,
  type PrivyClientConfig,
  type PrivyInterface,
} from "@privy-io/react-auth";
import { toSolanaWalletConnectors } from "@privy-io/react-auth/solana";
import { createSolanaRpc, createSolanaRpcSubscriptions } from "@solana/kit";
import type { Connection, Transaction } from "@solana/web3.js";
import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  type ReactNode,
} from "react";

const solanaRpcUrl =
  process.env.NEXT_PUBLIC_SOLANA_RPC_URL?.trim() ||
  "https://api.mainnet-beta.solana.com";
const solanaWsUrl = solanaRpcUrl.replace(/^https?:\/\//, "wss://");

type AppAuthContextValue = Pick<
  PrivyInterface,
  | "ready"
  | "authenticated"
  | "login"
  | "logout"
  | "getAccessToken"
  | "user"
> & {
  /** `NEXT_PUBLIC_PRIVY_APP_ID` is set and `PrivyProvider` is mounted. */
  privyClientConfigured: boolean;
  /** Active Privy Solana wallet address (embedded or external). */
  solanaWalletAddress: string | null;
  /** Active Privy Ethereum wallet address (embedded or external). */
  ethWalletAddress: string | null;
  /** Send a Solana Transaction via the active Privy Solana wallet. */
  sendPrivySolanaTransaction:
    | ((tx: Transaction, connection: Connection) => Promise<string>)
    | null;
  /** Send an Ethereum transaction (e.g. ERC-20 USDC transfer or Multi-Splitter withdraw) via Privy. */
  sendPrivyEthTransaction:
    | ((params: {
        to: `0x${string}`;
        data: `0x${string}`;
        chainId?: number;
      }) => Promise<string>)
    | null;
};

const AppAuthContext = createContext<AppAuthContextValue | null>(null);

const privyClientConfig: PrivyClientConfig = {
  solana: {
    rpcs: {
      "solana:mainnet": {
        rpc: createSolanaRpc(solanaRpcUrl),
        rpcSubscriptions: createSolanaRpcSubscriptions(solanaWsUrl),
      },
    },
  },
  appearance: {
    walletChainType: "ethereum-and-solana",
    showWalletLoginFirst: true,
    walletList: [
      "phantom",
      "solflare",
      "backpack",
      "detected_solana_wallets",
      "metamask",
      "coinbase_wallet",
      "rainbow",
      "detected_ethereum_wallets",
    ],
  },
  loginMethods: ["wallet", "email", "twitter", "farcaster"],
  externalWallets: {
    solana: {
      connectors: toSolanaWalletConnectors(),
    },
  },
  embeddedWallets: {
    createOnLogin: "users-without-wallets",
    solana: {
      createOnLogin: "users-without-wallets",
    },
    ethereum: {
      createOnLogin: "users-without-wallets",
    },
  },
};

const stubAuth: AppAuthContextValue = {
  ready: true,
  authenticated: false,
  user: null,
  login: () => {},
  logout: async () => {},
  getAccessToken: async () => null,
  privyClientConfigured: false,
  solanaWalletAddress: null,
  ethWalletAddress: null,
  sendPrivySolanaTransaction: null,
  sendPrivyEthTransaction: null,
};

function PrivyBridge({ children }: { children: ReactNode }) {
  const privy = usePrivy();
  const { wallets: solanaWallets } = useSolanaWallets();
  const { wallets: ethWallets } = useWallets();
  const { sendTransaction: privySendEth } = useSendTransaction();

  const activeSolWallet = solanaWallets[0] ?? null;
  const activeEthWallet = ethWallets[0] ?? null;

  const sendPrivySolanaTransaction = useCallback(
    async (tx: Transaction, connection: Connection): Promise<string> => {
      if (!activeSolWallet) {
        throw new Error("No Privy Solana wallet connected.");
      }
      return activeSolWallet.sendTransaction(tx, connection);
    },
    [activeSolWallet]
  );

  const sendPrivyEthTransaction = useCallback(
    async (params: {
      to: `0x${string}`;
      data: `0x${string}`;
      chainId?: number;
    }): Promise<string> => {
      if (!/^0x[0-9a-fA-F]{40}$/.test(params.to)) {
        throw new Error("Invalid Ethereum destination address.");
      }
      if (!/^0x[0-9a-fA-F]*$/.test(params.data)) {
        throw new Error("Invalid Ethereum transaction calldata.");
      }
      const expectedChainId =
        params.chainId ??
        (() => {
          const parsed = Number(process.env.NEXT_PUBLIC_ETH_PRIZE_CHAIN_ID ?? "1");
          return Number.isInteger(parsed) && parsed > 0 ? parsed : 1;
        })();

      // Embedded Privy Ethereum wallet: use Privy native sendTransaction modal
      if (activeEthWallet && activeEthWallet.walletClientType === "privy") {
        const res = await privySendEth({
          to: params.to,
          data: params.data,
          chainId: expectedChainId,
        });
        return res.hash;
      }
      // External Ethereum wallet connected via Privy (MetaMask, Coinbase, Rainbow)
      if (activeEthWallet) {
        const provider = await activeEthWallet.getEthereumProvider();
        const readChainId = async (): Promise<number> => {
          const hex = (await provider.request({ method: "eth_chainId" })) as string;
          const parsed = Number.parseInt(String(hex), 16);
          return Number.isFinite(parsed) ? parsed : -1;
        };

        let currentChainId = await readChainId();
        if (currentChainId !== expectedChainId) {
          try {
            await activeEthWallet.switchChain(expectedChainId);
          } catch (switchErr) {
            const reason =
              switchErr instanceof Error ? switchErr.message : "Network switch was cancelled.";
            throw new Error(
              `Please switch your Ethereum wallet to chain ID ${expectedChainId} before sending (${reason}).`
            );
          }
          currentChainId = await readChainId();
        }

        if (currentChainId !== expectedChainId) {
          throw new Error(
            `Wallet is still on wrong Ethereum network (detected chain ID ${currentChainId}, expected ${expectedChainId}). Transaction aborted.`
          );
        }

        const txHash = (await provider.request({
          method: "eth_sendTransaction",
          params: [
            {
              from: activeEthWallet.address,
              to: params.to,
              data: params.data,
              value: "0x0",
            },
          ],
        })) as string;
        return txHash;
      }
      // Fallback: Privy sendTransaction directly if embedded wallet is ready
      const res = await privySendEth({
        to: params.to,
        data: params.data,
        chainId: expectedChainId,
      });
      return res.hash;
    },
    [activeEthWallet, privySendEth]
  );

  const value = useMemo<AppAuthContextValue>(
    () => ({
      ready: privy.ready,
      authenticated: privy.authenticated,
      user: privy.user,
      login: privy.login,
      logout: privy.logout,
      getAccessToken: privy.getAccessToken,
      privyClientConfigured: true,
      solanaWalletAddress: activeSolWallet?.address ?? null,
      ethWalletAddress: activeEthWallet?.address ?? null,
      sendPrivySolanaTransaction: activeSolWallet
        ? sendPrivySolanaTransaction
        : null,
      sendPrivyEthTransaction: activeEthWallet ? sendPrivyEthTransaction : null,
    }),
    [
      privy.ready,
      privy.authenticated,
      privy.user,
      privy.login,
      privy.logout,
      privy.getAccessToken,
      activeSolWallet,
      activeEthWallet,
      sendPrivySolanaTransaction,
      sendPrivyEthTransaction,
    ]
  );
  return (
    <AppAuthContext.Provider value={value}>{children}</AppAuthContext.Provider>
  );
}

export function AppAuthProvider({ children }: { children: ReactNode }) {
  const appId = process.env.NEXT_PUBLIC_PRIVY_APP_ID ?? "";
  if (!appId) {
    return (
      <AppAuthContext.Provider value={stubAuth}>
        {children}
      </AppAuthContext.Provider>
    );
  }
  return (
    <PrivyProvider appId={appId} config={privyClientConfig}>
      <PrivyBridge>{children}</PrivyBridge>
    </PrivyProvider>
  );
}

export function useAppAuth(): AppAuthContextValue {
  const v = useContext(AppAuthContext);
  if (!v) {
    throw new Error("useAppAuth must be used within AppAuthProvider");
  }
  return v;
}
