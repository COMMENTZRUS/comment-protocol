import { prisma } from "@/lib/prisma";

export type AppPolicy = {
  appId: string;
  name: string;
  tippingEnabled: boolean;
  tipFeeBps: number;
  allowAgents: boolean;
  treasuryWallet: string | null;
};

export async function getAppPolicy(appId: string): Promise<AppPolicy | null> {
  const app = await prisma.protocolApp.findUnique({
    where: { id: appId },
    select: {
      id: true,
      name: true,
      tippingEnabled: true,
      tipFeeBps: true,
      moderationPolicyJson: true,
    },
  });
  if (!app) return null;

  const rawPolicy =
    app.moderationPolicyJson &&
    typeof app.moderationPolicyJson === "object" &&
    !Array.isArray(app.moderationPolicyJson)
      ? (app.moderationPolicyJson as Record<string, unknown>)
      : null;

  const allowAgents =
    rawPolicy?.allowAgents === true || rawPolicy?.allow_agents === true;

  const treasuryRaw =
    (typeof rawPolicy?.treasuryWallet === "string" && rawPolicy.treasuryWallet.trim()) ||
    (typeof rawPolicy?.treasury_wallet === "string" && rawPolicy.treasury_wallet.trim()) ||
    process.env.PROTOCOL_TREASURY_WALLET?.trim() ||
    null;

  return {
    appId: app.id,
    name: app.name,
    tippingEnabled: app.tippingEnabled,
    tipFeeBps: app.tipFeeBps,
    allowAgents,
    treasuryWallet: treasuryRaw,
  };
}
