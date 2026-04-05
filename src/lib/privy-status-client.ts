export type PrivyStatusResponse = {
  clientAppIdConfigured: boolean;
  serverSecretConfigured: boolean;
};

export async function getPrivyStatus(): Promise<PrivyStatusResponse | null> {
  try {
    const res = await fetch("/api/auth/privy-status", { cache: "no-store" });
    if (!res.ok) return null;
    return (await res.json()) as PrivyStatusResponse;
  } catch {
    return null;
  }
}

export const PRIVY_SERVER_SECRET_MISSING =
  "The server cannot verify Privy sign-in. Add PRIVY_APP_SECRET to your deployment (same Privy app as NEXT_PUBLIC_PRIVY_APP_ID) so comments and votes work.";
