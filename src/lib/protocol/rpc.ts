export function defaultRpcUrl(): string {
  const configured = process.env.SOLANA_RPC_URL?.trim();
  if (configured) return configured;
  if (process.env.NODE_ENV === "production") {
    return "https://api.mainnet-beta.solana.com";
  }
  return "https://api.devnet.solana.com";
}
