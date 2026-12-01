export type CommentTrustProps = {
  commitmentStatus?: string;
  verifiedOnChain?: boolean;
  humanityTier?: number;
  onChainBatchId?: string | null;
  commitTxSignature?: string | null;
  commentId?: string;
};

export function CommentTrustBadge({
  commitmentStatus,
  verifiedOnChain,
  humanityTier = 0,
  onChainBatchId,
  commitTxSignature,
  commentId,
}: CommentTrustProps) {
  const onChain = verifiedOnChain ?? commitmentStatus === "committed";
  const human = humanityTier >= 1;
  if (!onChain && !human) return null;

  const solanaHref = commitTxSignature
    ? `https://solscan.io/tx/${encodeURIComponent(commitTxSignature)}`
    : commentId
      ? `/api/v1/comment/${encodeURIComponent(commentId)}/proof`
      : null;

  const title = [
    onChain
      ? commitTxSignature
        ? "Committed on Solana (click to view on Solscan)"
        : "Committed on Solana (click to view Merkle proof)"
      : null,
    "Stored on IPFS",
    human ? "Verified human" : null,
    onChainBatchId ? `Batch ${onChainBatchId}` : null,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <span title={title} style={{ marginLeft: 6, fontSize: 10, color: "#828282" }}>
      {onChain &&
        (solanaHref ? (
          <a
            href={solanaHref}
            target="_blank"
            rel="noopener noreferrer"
            style={{ color: "#14b87a", textDecoration: "underline", textUnderlineOffset: 2 }}
          >
            ✓ Solana
          </a>
        ) : (
          <span style={{ color: "#14b87a" }}>✓ Solana</span>
        ))}
      {onChain ? " " : null}
      <span style={{ color: "#14b87a" }}>✓ IPFS</span>
      {human && <span style={{ color: "#14b87a" }}> ✓ Human</span>}
    </span>
  );
}
