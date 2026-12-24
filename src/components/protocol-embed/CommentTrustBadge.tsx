export type CommentTrustProps = {
  commitmentStatus?: string;
  verifiedOnChain?: boolean;
  humanityTier?: number;
  humanityVerified?: boolean;
  gitcoinVerified?: boolean;
  gitcoinScore?: number | null;
  onChainBatchId?: string | null;
  commitTxSignature?: string | null;
  commentId?: string;
};

export function CommentTrustBadge({
  commitmentStatus,
  verifiedOnChain,
  humanityTier = 0,
  humanityVerified = false,
  gitcoinVerified = false,
  gitcoinScore = null,
  onChainBatchId,
  commitTxSignature,
  commentId,
}: CommentTrustProps) {
  const onChain = verifiedOnChain ?? commitmentStatus === "committed";
  const hasPoH = Boolean(humanityVerified || gitcoinVerified || humanityTier >= 3);
  const signedHuman = humanityTier >= 1;
  const showHuman = hasPoH || signedHuman;
  if (!onChain && !showHuman) return null;

  const solanaHref = commitTxSignature
    ? `https://solscan.io/tx/${encodeURIComponent(commitTxSignature)}`
    : commentId
      ? `/api/v1/comment/${encodeURIComponent(commentId)}/proof`
      : null;

  const humanTitle =
    humanityVerified && gitcoinVerified
      ? `Verified human via Humanity Protocol & Gitcoin Passport${
          typeof gitcoinScore === "number" ? ` (score ${gitcoinScore.toFixed(1)})` : ""
        }`
      : humanityVerified
        ? "Verified human via Humanity Protocol hand scan"
        : gitcoinVerified
          ? `Verified human via Gitcoin / Human Passport${
              typeof gitcoinScore === "number" ? ` (score ${gitcoinScore.toFixed(1)})` : ""
            }`
          : humanityTier >= 3
            ? "Verified human (Humanity Protocol / Gitcoin Passport)"
            : signedHuman
              ? "Signed account"
              : null;

  const humanLabel =
    humanityVerified && gitcoinVerified
      ? "✓ Humanity + Gitcoin"
      : humanityVerified
        ? "✓ Humanity"
        : gitcoinVerified
          ? "✓ Gitcoin"
          : humanityTier >= 3
            ? "✓ Verified Human"
            : "✓ Human";

  const title = [
    onChain
      ? commitTxSignature
        ? "Committed on Solana (click to view on Solscan)"
        : "Committed on Solana (click to view Merkle proof)"
      : null,
    "Stored on IPFS",
    humanTitle,
    onChainBatchId ? `Batch ${onChainBatchId}` : null,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <span title={title} style={{ marginLeft: 4, fontSize: 10, color: "#828282" }}>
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
      {showHuman ? (
        <span style={{ color: hasPoH ? "#0d9488" : "#14b87a", fontWeight: hasPoH ? 700 : 400 }}>
          {" "}
          {humanLabel}
        </span>
      ) : null}
    </span>
  );
}
