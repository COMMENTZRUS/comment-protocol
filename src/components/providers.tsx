"use client";

import { PrivyProvider } from "@privy-io/react-auth";

export function Providers({ children }: { children: React.ReactNode }) {
  const appId = process.env.NEXT_PUBLIC_PRIVY_APP_ID ?? "";
  if (!appId) {
    return (
      <>
        <div className="border-b border-amber-700/50 bg-amber-950/90 px-4 py-2 text-center text-sm text-amber-100">
          Add{" "}
          <code className="rounded bg-black/30 px-1 font-mono text-xs">
            NEXT_PUBLIC_PRIVY_APP_ID
          </code>{" "}
          and{" "}
          <code className="rounded bg-black/30 px-1 font-mono text-xs">
            PRIVY_APP_SECRET
          </code>{" "}
          to enable Privy login.
        </div>
        {children}
      </>
    );
  }
  return <PrivyProvider appId={appId}>{children}</PrivyProvider>;
}
