import type { Connection } from "@solana/web3.js";

/**
 * Returns a reliable browser Solana JSON-RPC endpoint.
 * Uses `NEXT_PUBLIC_SOLANA_RPC_URL` if configured; otherwise routes through our
 * same-origin `/api/solana/rpc` proxy backed by server-side `SOLANA_RPC_URL`,
 * avoiding public `api.mainnet-beta.solana.com` HTTP 429 rate limits.
 */
export function getBrowserSolanaRpcUrl(): string {
  const configured = process.env.NEXT_PUBLIC_SOLANA_RPC_URL?.trim();
  if (configured) return configured;
  if (typeof window !== "undefined" && window.location?.origin) {
    return `${window.location.origin}/api/solana/rpc`;
  }
  return "https://api.mainnet-beta.solana.com";
}

/**
 * Polls `getSignatureStatuses` over HTTP until the transaction reaches the desired
 * commitment (`"confirmed"` or `"finalized"`). Unlike `confirmTransaction`, this works
 * reliably through HTTP-only RPC proxies (no WebSocket dependency).
 */
export async function waitForSolanaTxStatus(
  connection: Connection,
  signature: string,
  target: "confirmed" | "finalized" = "finalized",
  timeoutMs = 75_000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await connection.getSignatureStatuses([signature], {
        searchTransactionHistory: true,
      });
      const st = res?.value?.[0];
      if (st) {
        if (st.err != null) {
          throw new Error("Solana transaction failed on-chain.");
        }
        const level = st.confirmationStatus;
        if (target === "finalized" && level === "finalized") {
          return;
        }
        if (
          target === "confirmed" &&
          (level === "confirmed" || level === "finalized")
        ) {
          return;
        }
      }
    } catch (err) {
      if (err instanceof Error && err.message.includes("failed on-chain")) {
        throw err;
      }
      // Transient RPC poll error — retry until deadline
    }
    await new Promise((r) => setTimeout(r, 2_000));
  }
  throw new Error(
    `Timed out waiting for Solana ${target} status. Your signature was saved — wait a few seconds and click Retry.`
  );
}
