"use client";

import {
  PrivyProvider,
  usePrivy,
  type PrivyClientConfig,
  type PrivyInterface,
} from "@privy-io/react-auth";
import {
  createContext,
  useContext,
  useMemo,
  type ReactNode,
} from "react";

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
};

const AppAuthContext = createContext<AppAuthContextValue | null>(null);

const privyClientConfig: PrivyClientConfig = {
  loginMethods: ["wallet", "email", "twitter", "farcaster"],
  embeddedWallets: {
    createOnLogin: "users-without-wallets",
    solana: {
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
};

function PrivyBridge({ children }: { children: ReactNode }) {
  const privy = usePrivy();
  const value = useMemo<AppAuthContextValue>(
    () => ({
      ready: privy.ready,
      authenticated: privy.authenticated,
      user: privy.user,
      login: privy.login,
      logout: privy.logout,
      getAccessToken: privy.getAccessToken,
      privyClientConfigured: true,
    }),
    [
      privy.ready,
      privy.authenticated,
      privy.user,
      privy.login,
      privy.logout,
      privy.getAccessToken,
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
