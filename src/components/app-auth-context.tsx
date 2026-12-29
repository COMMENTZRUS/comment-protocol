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
import { getBrowserSolanaRpcUrl } from "@/lib/solana-client-rpc";
import { clearWebDelegatedSession } from "@/lib/web-session-key";
import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useSyncExternalStore,
  type ReactNode,
} from "react";

const emptySubscribe = () => () => {};

export type LinkedWalletItem = {
  address: string;
  chainType: "solana" | "ethereum";
  walletClientType: string;
  isEmbedded: boolean;
  linked: boolean;
  connectedNow: boolean;
};

type AppAuthContextValue = Pick<
  PrivyInterface,
  | "ready"
  | "authenticated"
  | "login"
  | "logout"
  | "getAccessToken"
  | "user"
  | "linkWallet"
  | "connectWallet"
  | "unlinkWallet"
> & {
  /** `NEXT_PUBLIC_PRIVY_APP_ID` is set and `PrivyProvider` is mounted. */
  privyClientConfigured: boolean;
  /** All wallets linked to the user's Privy account and/or connected in the current browser session. */
  connectedWallets: LinkedWalletItem[];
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
  /** Send an Ethereum transaction (e.g. ETH tip, ERC-20 USDC transfer, or Multi-Splitter withdraw) via Privy. */
  sendPrivyEthTransaction:
    | ((params: {
        to: `0x${string}`;
        data?: `0x${string}`;
        value?: bigint;
        chainId?: number;
      }) => Promise<string>)
    | null;
};

const AppAuthContext = createContext<AppAuthContextValue | null>(null);

function createClientPrivyConfig(): PrivyClientConfig {
  const configuredRpc = process.env.NEXT_PUBLIC_SOLANA_RPC_URL?.trim();
  const solanaRpcUrl = getBrowserSolanaRpcUrl();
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
  linkWallet: () => {},
  connectWallet: () => {},
  unlinkWallet: async () => {
    throw new Error("Privy is not configured.");
  },
  privyClientConfigured: false,
  connectedWallets: [],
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

function isEmbeddedEthWallet(wallet: {
  walletClientType?: string | null;
  connectorType?: string | null;
}): boolean {
  return (
    wallet.walletClientType === "privy" ||
    wallet.walletClientType === "privy-v2" ||
    wallet.connectorType === "embedded"
  );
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
    ethWallets.find((w) => !isEmbeddedEthWallet(w)) ??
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
      data?: `0x${string}`;
      value?: bigint;
      chainId?: number;
    }): Promise<string> => {
      const targetChainId =
        typeof params.chainId === "number" &&
        Number.isInteger(params.chainId) &&
        params.chainId > 0
          ? params.chainId
          : 1;

      // Embedded Privy Ethereum wallet: use Privy native sendTransaction modal
      if (activeEthWallet && isEmbeddedEthWallet(activeEthWallet)) {
        const res = await privySendEth({
          to: params.to,
          ...(params.data ? { data: params.data } : {}),
          ...(params.value !== undefined ? { value: params.value } : {}),
          chainId: targetChainId,
        });
        return res.hash;
      }
      // External Ethereum wallet connected via Privy (MetaMask, Coinbase, Rainbow, Phantom ETH)
      if (activeEthWallet) {
        await activeEthWallet.switchChain(targetChainId);
        const provider = await activeEthWallet.getEthereumProvider();
        const targetHex = `0x${targetChainId.toString(16)}`;
        const currentHex = String(
          (await provider.request({ method: "eth_chainId" })) ?? ""
        ).toLowerCase();
        if (currentHex !== targetHex) {
          throw new Error(
            `Please switch your Ethereum wallet to chain ${targetHex} before sending.`
          );
        }
        const valueHex =
          params.value !== undefined && params.value > BigInt(0)
            ? `0x${params.value.toString(16)}`
            : "0x0";
        const txHash = (await provider.request({
          method: "eth_sendTransaction",
          params: [
            {
              from: activeEthWallet.address,
              to: params.to,
              ...(params.data ? { data: params.data } : {}),
              value: valueHex,
            },
          ],
        })) as string;
        return txHash;
      }
      // Fallback: Privy sendTransaction directly if embedded wallet is ready
      const res = await privySendEth({
        to: params.to,
        ...(params.data ? { data: params.data } : {}),
        ...(params.value !== undefined ? { value: params.value } : {}),
        chainId: targetChainId,
      });
      return res.hash;
    },
    [activeEthWallet, privySendEth]
  );

  const connectedWallets = useMemo<LinkedWalletItem[]>(() => {
    const map = new Map<string, LinkedWalletItem>();

    // 1. All permanently linked wallets on the Privy user profile (Solana + Ethereum)
    for (const acct of privy.user?.linkedAccounts ?? []) {
      if (acct.type !== "wallet") continue;
      if (acct.chainType !== "solana" && acct.chainType !== "ethereum") continue;
      const addr = acct.address?.trim();
      if (!addr) continue;
      const norm = acct.chainType === "ethereum" ? addr.toLowerCase() : addr;
      const clientType = acct.walletClientType ?? "unknown";
      const isEmbedded = isEmbeddedEthWallet({
        walletClientType: clientType,
        connectorType: acct.connectorType,
      });
      map.set(`${acct.chainType}:${norm}`, {
        address: addr,
        chainType: acct.chainType,
        walletClientType: clientType,
        isEmbedded,
        linked: true,
        connectedNow: false,
      });
    }

    // 2. Mark or append active session Solana wallets
    for (const sw of solanaWallets) {
      const addr = sw.address?.trim();
      if (!addr) continue;
      const key = `solana:${addr}`;
      const existing = map.get(key);
      if (existing) {
        existing.connectedNow = true;
      } else {
        const external = isExternalSolana(sw);
        map.set(key, {
          address: addr,
          chainType: "solana",
          walletClientType: sw.standardWallet?.name ?? (external ? "solana" : "privy"),
          isEmbedded: !external,
          linked: false,
          connectedNow: true,
        });
      }
    }

    // 3. Mark or append active session Ethereum wallets
    for (const ew of ethWallets) {
      const addr = ew.address?.trim();
      if (!addr) continue;
      const key = `ethereum:${addr.toLowerCase()}`;
      const existing = map.get(key);
      if (existing) {
        existing.connectedNow = true;
      } else {
        const isEmbedded = isEmbeddedEthWallet(ew);
        map.set(key, {
          address: addr,
          chainType: "ethereum",
          walletClientType: ew.walletClientType ?? "ethereum",
          isEmbedded,
          linked: false,
          connectedNow: true,
        });
      }
    }

    return [...map.values()].sort((a, b) => {
      // External linked wallets first, embedded wallets last
      if (a.isEmbedded !== b.isEmbedded) return a.isEmbedded ? 1 : -1;
      if (a.linked !== b.linked) return a.linked ? -1 : 1;
      if (a.connectedNow !== b.connectedNow) return a.connectedNow ? -1 : 1;
      if (a.chainType !== b.chainType) return a.chainType === "solana" ? -1 : 1;
      return a.address.localeCompare(b.address);
    });
  }, [privy.user?.linkedAccounts, solanaWallets, ethWallets]);

  const privyLogout = privy.logout;
  const logout = useCallback(async () => {
    clearWebDelegatedSession();
    return privyLogout();
  }, [privyLogout]);

  const value = useMemo<AppAuthContextValue>(
    () => ({
      ready: privy.ready,
      authenticated: privy.authenticated,
      user: privy.user,
      login: privy.login,
      logout,
      getAccessToken: privy.getAccessToken,
      linkWallet: privy.linkWallet,
      connectWallet: privy.connectWallet,
      unlinkWallet: privy.unlinkWallet,
      privyClientConfigured: true,
      connectedWallets,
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
      logout,
      privy.getAccessToken,
      privy.linkWallet,
      privy.connectWallet,
      privy.unlinkWallet,
      connectedWallets,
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
  if (v === null) {
    if (process.env.NODE_ENV !== "production") {
      console.warn(
        "[useAppAuth] Called outside <AppAuthProvider>; falling back to stubAuth.",
      );
    }
    return stubAuth;
  }
  return v;
}
