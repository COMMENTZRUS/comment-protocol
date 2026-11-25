import { prisma } from "@/lib/prisma";
import { getTargetIntelligence } from "./intelligence";

export type ModerationRecommendation = {
  targetHash: string;
  appId: string;
  latent: true;
  moderationUiEnabled: boolean;
  riskScore: number;
  recommendedLens: string;
  openReports: number;
  hiddenComments: number;
  suggestedActions: string[];
  trust: Awaited<ReturnType<typeof getTargetIntelligence>>;
};

export function isModerationUiEnabled(): boolean {
  return process.env.MODERATION_UI_ENABLED?.trim().toLowerCase() === "true";
}

export async function getModerationRecommendation(
  appId: string,
  targetHash: string,
): Promise<ModerationRecommendation> {
  const [trust, openReports, hiddenComments, defaultLens] = await Promise.all([
    getTargetIntelligence(appId, targetHash),
    prisma.protocolReport.count({
      where: {
        status: "open",
        comment: { appId, targetHash, hidden: false },
      },
    }),
    prisma.protocolComment.count({
      where: { appId, targetHash, hidden: true },
    }),
    prisma.protocolModerationLens.findFirst({
      where: { appId, slug: "default" },
    }),
  ]);

  let recommendedLens = defaultLens?.slug ?? "default";
  const suggestedActions: string[] = [];

  if (trust.botRisk === "high") {
    recommendedLens = "verified_human_only";
    suggestedActions.push("Apply verified_human_only lens via API");
  }
  if (openReports >= 3) {
    recommendedLens = "no_spam";
    suggestedActions.push("Review open reports via admin API");
  }
  if (trust.controversyScore >= 70) {
    suggestedActions.push("High controversy — consider thread gate");
  }

  const riskScore = Math.min(
    100,
    Math.round(
      (trust.botRisk === "high" ? 40 : trust.botRisk === "medium" ? 20 : 0) +
        openReports * 8 +
        hiddenComments * 5 +
        (100 - trust.trustScore) * 0.3,
    ),
  );

  return {
    targetHash,
    appId,
    latent: true,
    moderationUiEnabled: isModerationUiEnabled(),
    riskScore,
    recommendedLens,
    openReports,
    hiddenComments,
    suggestedActions,
    trust,
  };
}

export type LensRules = {
  minHumanityTier?: number;
  minReputation?: number;
  hideReported?: boolean;
};

export async function getLensRules(
  appId: string,
  lensSlug: string,
): Promise<LensRules | null> {
  const lens = await prisma.protocolModerationLens.findUnique({
    where: { appId_slug: { appId, slug: lensSlug } },
  });
  if (!lens?.rulesJson || typeof lens.rulesJson !== "object" || Array.isArray(lens.rulesJson)) {
    return null;
  }
  return lens.rulesJson as LensRules;
}

export async function commentIdsWithOpenReports(appId: string, targetHash: string): Promise<Set<string>> {
  const rows = await prisma.protocolReport.findMany({
    where: {
      status: "open",
      comment: { appId, targetHash },
    },
    select: { commentId: true },
    take: 500,
  });
  return new Set(rows.map((r) => r.commentId));
}
