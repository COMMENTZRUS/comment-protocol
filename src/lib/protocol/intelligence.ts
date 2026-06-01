import { prisma } from "@/lib/prisma";

export type TargetIntelligence = {
  targetHash: string;
  appId: string;
  commentCount: number;
  verifiedHumanCount: number;
  reputationWeightedScore: number;
  controversyScore: number;
  trustScore: number;
  botRisk: "low" | "medium" | "high";
  sentiment: "unknown";
  summary: null;
  topArgumentsFor: string[];
  topArgumentsAgainst: string[];
  topCommunityNote: string | null;
};

function botRiskFromRatio(ratio: number): "low" | "medium" | "high" {
  if (ratio >= 0.6) return "low";
  if (ratio >= 0.3) return "medium";
  return "high";
}

export async function getTargetIntelligence(
  appId: string,
  targetHash: string,
): Promise<TargetIntelligence> {
  const rows = await prisma.protocolComment.findMany({
    where: { appId, targetHash, hidden: false },
    select: {
      upvotes: true,
      downvotes: true,
      user: { select: { humanityTier: true, protocolReputationScore: true } },
      authorWallet: true,
    },
  });

  const commentCount = rows.length;
  const verifiedHumanCount = rows.filter((r) => (r.user?.humanityTier ?? 0) >= 1).length;
  const humanRatio = commentCount > 0 ? verifiedHumanCount / commentCount : 0;

  let weightedSum = 0;
  let weightTotal = 0;
  let controversySum = 0;

  for (const row of rows) {
    const rep = row.user?.protocolReputationScore ?? 0;
    const voteWeight = Math.max(1, row.upvotes - row.downvotes + 1);
    weightedSum += rep * voteWeight;
    weightTotal += voteWeight;
    const totalVotes = row.upvotes + row.downvotes;
    if (totalVotes > 0) {
      controversySum += Math.min(100, (Math.min(row.upvotes, row.downvotes) / totalVotes) * 200);
    }
  }

  const reputationWeightedScore =
    weightTotal > 0 ? Math.round(Math.min(100, weightedSum / weightTotal)) : 0;
  const controversyScore =
    commentCount > 0 ? Math.round(controversySum / commentCount) : 0;
  const trustScore = Math.round(
    reputationWeightedScore * 0.5 + humanRatio * 50 + (commentCount > 0 ? 10 : 0),
  );

  const helpfulNote = await prisma.protocolCommunityNote.findFirst({
    where: {
      appId,
      status: "helpful",
      comment: { targetHash, hidden: false },
    },
    orderBy: { reputationWeight: "desc" },
    select: { noteBody: true },
  });

  return {
    targetHash,
    appId,
    commentCount,
    verifiedHumanCount,
    reputationWeightedScore,
    controversyScore,
    trustScore: Math.min(100, trustScore),
    botRisk: botRiskFromRatio(humanRatio),
    sentiment: "unknown",
    summary: null,
    topArgumentsFor: [],
    topArgumentsAgainst: [],
    topCommunityNote: helpfulNote?.noteBody ?? null,
  };
}
