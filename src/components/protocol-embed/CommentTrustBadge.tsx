export type CommentTrustProps = {
  commitmentStatus?: string;
  verifiedOnChain?: boolean;
  humanityTier?: number;
  onChainBatchId?: string | null;
};

export function CommentTrustBadge({
  commitmentStatus,
  verifiedOnChain,
  humanityTier = 0,
  onChainBatchId,
}: CommentTrustProps) {
  const onChain = verifiedOnChain ?? commitmentStatus === "committed";
  const human = humanityTier >= 1;
  if (!onChain && !human) return null;

  const title = [
    onChain ? "Committed on Solana" : null,
    "Stored on IPFS",
    human ? "Verified human" : null,
    onChainBatchId ? `Batch ${onChainBatchId}` : null,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <span title={title} style={{ marginLeft: 6, fontSize: 10, color: "#828282" }}>
      {onChain && <span style={{ color: "#14b87a" }}>✓ Solana </span>}
      <span style={{ color: "#14b87a" }}>✓ IPFS</span>
      {human && <span style={{ color: "#14b87a" }}> ✓ Human</span>}
    </span>
  );
}
