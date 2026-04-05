"use client";

import { AppAuthProvider } from "@/components/app-auth-context";
import { UsernameOnboardingGate } from "@/components/username-onboarding-gate";

export function Providers({ children }: { children: React.ReactNode }) {
  const appId = process.env.NEXT_PUBLIC_PRIVY_APP_ID ?? "";
  return (
    <AppAuthProvider>
      {!appId ? (
        <div className="privy-debug">
          Add{" "}
          <code className="rounded bg-black/30 px-1 font-mono text-xs">
            NEXT_PUBLIC_PRIVY_APP_ID
          </code>{" "}
          and{" "}
          <code className="rounded bg-black/30 px-1 font-mono text-xs">
            PRIVY_APP_SECRET
          </code>{" "}
          to enable Privy login and server-verified comments.
        </div>
      ) : null}
      <UsernameOnboardingGate />
      {children}
    </AppAuthProvider>
  );
}
