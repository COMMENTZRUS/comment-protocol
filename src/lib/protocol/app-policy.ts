import { prisma } from "@/lib/prisma";

export type AppPolicy = {
  appId: string;
  name: string;
  tippingEnabled: boolean;
  tipFeeBps: number;
  allowAgents: boolean;
  treasuryWallet: string | null;
  moderationPolicy: Record<string, unknown> | null;
};

export async function getAppPolicy(appId: string): Promise<AppPolicy | null> {
  const app = await prisma.protocolApp.findUnique({ where: { id: appId } });
  if (!app) return null;

  const moderationPolicy =
    app.moderationPolicyJson && typeof app.moderationPolicyJson === "object"
      ? (app.moderationPolicyJson as Record<string, unknown>)
      : null;

  const allowAgents =
    moderationPolicy?.allowAgents === true || moderationPolicy?.allow_agents === true;

  const treasuryRaw =
    (typeof moderationPolicy?.treasuryWallet === "string" && moderationPolicy.treasuryWallet) ||
    (typeof moderationPolicy?.treasury_wallet === "string" && moderationPolicy.treasury_wallet) ||
    process.env.PROTOCOL_TREASURY_WALLET?.trim() ||
    null;

  return {
    appId: app.id,
    name: app.name,
    tippingEnabled: app.tippingEnabled,
    tipFeeBps: app.tipFeeBps,
    allowAgents,
    treasuryWallet: treasuryRaw,
    moderationPolicy,
  };
}
