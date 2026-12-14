import { prisma } from "@/lib/prisma";
import { verifyBearerAccessToken } from "@/lib/privy";
import { verifyExtensionSessionBearer } from "@/lib/extension-session";
import {
  ensureHumanityTierForAuthedUser,
  HUMANITY_TIER_PRIVY_AUTH,
} from "@/lib/protocol/reputation";

export async function getAuthedDbUserWithMeta(authorization: string | null) {
  const extSession = verifyExtensionSessionBearer(authorization);
  if (extSession) {
    const user = await prisma.user.findUnique({
      where: { id: extSession.uid },
    });
    if (!user || user.privyDid !== extSession.did) return null;
    if ((user.humanityTier ?? 0) < HUMANITY_TIER_PRIVY_AUTH) {
      await ensureHumanityTierForAuthedUser(user.id);
    }
    return { user, verifiedExtPubkey: extSession.epk };
  }

  const verified = await verifyBearerAccessToken(authorization);
  if (!verified) return null;
  const user = await prisma.user.upsert({
    where: { privyDid: verified.userId },
    create: { privyDid: verified.userId, humanityTier: HUMANITY_TIER_PRIVY_AUTH },
    update: {},
  });
  if ((user.humanityTier ?? 0) < HUMANITY_TIER_PRIVY_AUTH) {
    await ensureHumanityTierForAuthedUser(user.id);
  }
  return { user, verifiedExtPubkey: null as string | null };
}

export async function getAuthedDbUser(authorization: string | null) {
  const res = await getAuthedDbUserWithMeta(authorization);
  return res?.user ?? null;
}
