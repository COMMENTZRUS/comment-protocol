"use client";

import { AppAuthProvider } from "@/components/app-auth-context";
import { UsernameOnboardingGate } from "@/components/username-onboarding-gate";

export function Providers({ children }: { children: React.ReactNode }) {
  return (
    <AppAuthProvider>
      <UsernameOnboardingGate />
      {children}
    </AppAuthProvider>
  );
}
