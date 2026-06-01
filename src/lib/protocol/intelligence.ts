import { prisma } from "@/lib/prisma";
import { tryLlmTargetSummary } from "./intelligence-llm";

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
  summary: string | null;
  topArgumentsFor: string[];
  topArgumentsAgainst: string[];
  topCommunityNote: string | null;
  tipCount: number;
};

function botRiskFromRatio(ratio: number): "low" | "medium" | "high" {
  if (ratio >= 0.6) return "low";
  if (ratio >= 0.3) return "medium";
  return "high";
}

function excerpt(body: string, max = 120): string {
  const t = body.trim().replace(/\s+/g, " ");
  return t.length <= max ? t : `${t.slice(0, max - 1)}…`;
}

function buildHeuristicSummary(
  commentCount: number,
  verifiedHumanCount: number,
  topBodies: string[],
): string | null {
  if (commentCount === 0) return null;
  const humanPct = Math.round((verifiedHumanCount / commentCount) * 100);
  const themes = topBodies.slice(0, 3).map((b) => excerpt(b, 80));
  const themePart =
    themes.length > 0 ? ` Recent comments mention: ${themes.join(" · ")}.` : "";
  return `${commentCount} comment${commentCount === 1 ? "" : "s"}, ${humanPct}% from verified humans.${themePart}`;
}

export async function getTargetIntelligence(
  appId: string,
  targetHash: string,
): Promise<TargetIntelligence> {
  const rows = await prisma.protocolComment.findMany({
    where: { appId, targetHash, hidden: false },
    select: {
      id: true,
      body: true,
      upvotes: true,
      downvotes: true,
      score: true,
      user: { select: { humanityTier: true, protocolReputationScore: true } },
      authorWallet: true,
    },
    orderBy: [{ score: "desc" }, { createdAt: "desc" }],
    take: 200,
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

  const commentIds = rows.map((r) => r.id);
  const tipCount =
    commentIds.length === 0
      ? 0
      : await prisma.protocolCommentTip.count({
          where: { commentId: { in: commentIds } },
        });

  const helpfulNote = await prisma.protocolCommunityNote.findFirst({
    where: {
      appId,
      status: "helpful",
      comment: { targetHash, hidden: false },
    },
    orderBy: { reputationWeight: "desc" },
    select: { noteBody: true },
  });

  const topBodies = rows
    .slice()
    .sort((a, b) => b.score - a.score)
    .slice(0, 5)
    .map((r) => r.body);

  const heuristic = buildHeuristicSummary(commentCount, verifiedHumanCount, topBodies);
  const llm =
    (await tryLlmTargetSummary({
      urlHint: targetHash.slice(0, 16),
      commentCount,
      verifiedHumanCount,
      topBodies,
    })) ?? null;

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
    summary: llm ?? heuristic,
    topArgumentsFor: [],
    topArgumentsAgainst: [],
    topCommunityNote: helpfulNote?.noteBody ?? null,
    tipCount,
  };
}
