import { prisma } from "@/lib/prisma";

export type ThreadGateResult = {
  allowed: boolean;
  reason?: string;
  gate?: {
    minHumanityTier: number;
    minReputation: number;
    requiredTokenMint: string | null;
  };
};

export async function checkThreadGate(input: {
  appId: string;
  targetHash: string;
  humanityTier?: number;
  reputation?: number;
}): Promise<ThreadGateResult> {
  const gate = await prisma.protocolThreadGate.findUnique({
    where: {
      appId_targetHash: { appId: input.appId, targetHash: input.targetHash },
    },
  });

  if (!gate || !gate.enabled) return { allowed: true };

  const humanity = input.humanityTier ?? 0;
  const rep = input.reputation ?? 0;

  if (humanity < gate.minHumanityTier) {
    return {
      allowed: false,
      reason: `Requires humanity tier ${gate.minHumanityTier}+`,
      gate: {
        minHumanityTier: gate.minHumanityTier,
        minReputation: gate.minReputation,
        requiredTokenMint: gate.requiredTokenMint,
      },
    };
  }

  if (rep < gate.minReputation) {
    return {
      allowed: false,
      reason: `Requires reputation ${gate.minReputation}+`,
      gate: {
        minHumanityTier: gate.minHumanityTier,
        minReputation: gate.minReputation,
        requiredTokenMint: gate.requiredTokenMint,
      },
    };
  }

  if (gate.requiredTokenMint) {
    return {
      allowed: false,
      reason: "Token gate configured — verify holdings client-side before post",
      gate: {
        minHumanityTier: gate.minHumanityTier,
        minReputation: gate.minReputation,
        requiredTokenMint: gate.requiredTokenMint,
      },
    };
  }

  return { allowed: true };
}

export async function getThreadGate(appId: string, targetHash: string) {
  return prisma.protocolThreadGate.findUnique({
    where: { appId_targetHash: { appId, targetHash } },
  });
}
