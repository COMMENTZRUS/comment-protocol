"use client";

import {
  PrivyProvider,
  usePrivy,
  useSendTransaction,
  useWallets as useEvmWallets,
  type PrivyClientConfig,
  type PrivyInterface,
} from "@privy-io/react-auth";
import {
  toSolanaWalletConnectors,
  useSignTransaction as useSolanaSignTransaction,
  useWallets as useSolanaWallets,
} from "@privy-io/react-auth/solana";
import { createSolanaRpc, createSolanaRpcSubscriptions } from "@solana/kit";
import type { Connection, Transaction } from "@solana/web3.js";
import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useSyncExternalStore,
  type ReactNode,
} from "react";

const emptySubscribe = () => () => {};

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
  /** Active Privy Solana wallet address (external wallet preferred over embedded). */
  solanaWalletAddress: string | null;
  /** True when the active Privy Solana wallet is an external extension (e.g. Phantom/Solflare), not an embedded wallet. */
  isExternalSolanaWallet: boolean;
  /** Active Privy Ethereum wallet address (external wallet preferred over embedded). */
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

function createClientPrivyConfig(): PrivyClientConfig {
  const configuredRpc = process.env.NEXT_PUBLIC_SOLANA_RPC_URL?.trim();
  const solanaRpcUrl =
    configuredRpc ||
    (typeof window !== "undefined" && window.location?.origin
      ? `${window.location.origin}/api/solana/rpc`
      : "https://api.mainnet-beta.solana.com");
  const solanaWsUrl = (
    configuredRpc || "https://api.mainnet-beta.solana.com"
  ).replace(/^https?:\/\//, "wss://");

  return {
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
        "detected_solana_wallets",
        "detected_ethereum_wallets",
        "phantom",
        "solflare",
        "backpack",
        "metamask",
        "coinbase_wallet",
        "rainbow",
      ],
    },
    loginMethods: ["wallet", "email", "twitter", "farcaster"],
    externalWallets: {
      solana: {
        connectors: toSolanaWalletConnectors({ shouldAutoConnect: false }),
      },
    },
    embeddedWallets: {
      solana: {
        createOnLogin: "users-without-wallets",
      },
      ethereum: {
        createOnLogin: "users-without-wallets",
      },
    },
  };
}

const stubAuth: AppAuthContextValue = {
  ready: true,
  authenticated: false,
  user: null,
  login: () => {},
  logout: async () => {},
  getAccessToken: async () => null,
  privyClientConfigured: false,
  solanaWalletAddress: null,
  isExternalSolanaWallet: false,
  ethWalletAddress: null,
  sendPrivySolanaTransaction: null,
  sendPrivyEthTransaction: null,
};

const hydratingAuth: AppAuthContextValue = {
  ...stubAuth,
  ready: false,
  privyClientConfigured: true,
};

function isExternalSolana(wallet: {
  standardWallet?: { name?: string };
}): boolean {
  const name = wallet.standardWallet?.name?.toLowerCase() ?? "";
  return Boolean(name && !name.includes("privy"));
}

function PrivyBridge({ children }: { children: ReactNode }) {
  const privy = usePrivy();
  const { wallets: solanaWallets } = useSolanaWallets();
  const { signTransaction: signSolanaTx } = useSolanaSignTransaction();
  const { wallets: ethWallets } = useEvmWallets();
  const { sendTransaction: privySendEth } = useSendTransaction();

  // Prefer connected external wallets (Phantom, Solflare, Backpack, MetaMask) over Privy embedded wallet
  const activeSolWallet =
    solanaWallets.find((w) => isExternalSolana(w)) ??
    solanaWallets[0] ??
    null;
  const activeSolIsExternal = activeSolWallet
    ? isExternalSolana(activeSolWallet)
    : false;
  const activeEthWallet =
    ethWallets.find((w) => w.walletClientType !== "privy") ??
    ethWallets[0] ??
    null;

  const sendPrivySolanaTransaction = useCallback(
    async (tx: Transaction, connection: Connection): Promise<string> => {
      if (!activeSolWallet) {
        throw new Error("No Privy Solana wallet connected.");
      }
      const rawBytes = tx.serialize({
        requireAllSignatures: false,
        verifySignatures: false,
      });
      const { signedTransaction } = await signSolanaTx({
        transaction: new Uint8Array(rawBytes),
        wallet: activeSolWallet,
        chain: "solana:mainnet",
      });
      const sig = await connection.sendRawTransaction(signedTransaction, {
        skipPreflight: false,
        preflightCommitment: "confirmed",
      });
      return sig;
    },
    [activeSolWallet, signSolanaTx]
  );

  const sendPrivyEthTransaction = useCallback(
    async (params: {
      to: `0x${string}`;
      data: `0x${string}`;
      chainId?: number;
    }): Promise<string> => {
      // Embedded Privy Ethereum wallet: use Privy native sendTransaction modal
      if (activeEthWallet && activeEthWallet.walletClientType === "privy") {
        const res = await privySendEth({
          to: params.to,
          data: params.data,
          ...(params.chainId ? { chainId: params.chainId } : {}),
        });
        return res.hash;
      }
      // External Ethereum wallet connected via Privy (MetaMask, Coinbase, Rainbow, Phantom ETH)
      if (activeEthWallet) {
        if (params.chainId) {
          await activeEthWallet.switchChain(params.chainId);
        }
        const provider = await activeEthWallet.getEthereumProvider();
        if (params.chainId) {
          const targetHex = `0x${params.chainId.toString(16)}`;
          const currentHex = String(
            (await provider.request({ method: "eth_chainId" })) ?? ""
          ).toLowerCase();
          if (currentHex !== targetHex) {
            throw new Error(
              `Please switch your Ethereum wallet to chain ${targetHex} before sending.`
            );
          }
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
        ...(params.chainId ? { chainId: params.chainId } : {}),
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
      isExternalSolanaWallet: activeSolIsExternal,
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
      activeSolIsExternal,
      activeEthWallet,
      sendPrivySolanaTransaction,
      sendPrivyEthTransaction,
    ]
  );
  return (
    <AppAuthContext.Provider value={value}>{children}</AppAuthContext.Provider>
  );
}

function ClientPrivyWrapper({
  appId,
  children,
}: {
  appId: string;
  children: ReactNode;
}) {
  // Initialize toSolanaWalletConnectors() strictly in the browser after mount so
  // Wallet Standard extensions (Phantom, Solflare, Backpack) are reliably detected.
  const config = useMemo(() => createClientPrivyConfig(), []);
  return (
    <PrivyProvider appId={appId} config={config}>
      <PrivyBridge>{children}</PrivyBridge>
    </PrivyProvider>
  );
}

export function AppAuthProvider({ children }: { children: ReactNode }) {
  const appId = process.env.NEXT_PUBLIC_PRIVY_APP_ID ?? "";
  const mounted = useSyncExternalStore(
    emptySubscribe,
    () => true,
    () => false
  );

  if (!appId) {
    return (
      <AppAuthContext.Provider value={stubAuth}>
        {children}
      </AppAuthContext.Provider>
    );
  }

  if (!mounted) {
    return (
      <AppAuthContext.Provider value={hydratingAuth}>
        {children}
      </AppAuthContext.Provider>
    );
  }

  return <ClientPrivyWrapper appId={appId}>{children}</ClientPrivyWrapper>;
}

export function useAppAuth(): AppAuthContextValue {
  const v = useContext(AppAuthContext);
  if (!v) {
    throw new Error("useAppAuth must be used within AppAuthProvider");
  }
  return v;
}
