"use client";

import { PrivyProvider } from "@privy-io/react-auth";

export function Providers({ children }: { children: React.ReactNode }) {
  const appId = process.env.NEXT_PUBLIC_PRIVY_APP_ID ?? "";
  if (!appId) {
    return (
      <>
        <div className="privy-debug">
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
